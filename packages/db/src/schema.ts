import {
  JOB_EXTERNAL_PUBLICATION_POLICY_VERSION,
  jobExternalPublicationModeSchema,
  jobPublicationDeliveryDestinationSchema,
  jobPublicationDeliveryOutcomeSchema,
  jobPublicationDeliveryStatusSchema,
  jobPublicationEventKindSchema,
  type OccupationDisplayNames,
  UNANSWERED_QUESTION_SECTION_IDS,
} from "@matchwire/schema";
import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  check,
  date,
  doublePrecision,
  foreignKey,
  index,
  integer,
  jsonb,
  pgSchema,
  pgTable,
  primaryKey,
  real,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
  vector,
} from "drizzle-orm/pg-core";
import type {
  AgentActivityKind,
  JobPublicationDeliveryDestination,
  JobPublicationDeliveryNotification,
  JobPublicationDeliveryOutcome,
  JobPublicationDeliveryStatus,
  JobPublicationEventKind,
  AskResponse,
  AvailabilitySlotSource,
  CandidacyState,
  CandidateProfile,
  CalendarConnectorProvider,
  CompanyProfile,
  ConsentEventKind,
  DelegationVerb,
  DraftingMoment,
  EndPriorEmployment,
  EmploymentSource,
  EmploymentState,
  EmploymentType,
  EmailSuppressionReason,
  EmployerImportDraft,
  EvaluationAspectAnswer,
  EvaluationAspectStage,
  JobEvaluationForm,
  JobConditionClassification,
  JobConditionRule,
  EvaluationGrade,
  EvaluationRequestOrigin,
  ImportConnectorProvider,
  ImportSourceDraft,
  ImportSourceErrorCode,
  ImportSourceKind,
  ImportSourceStage,
  ImportSourceStatus,
  ImportSourceThumbnailStatus,
  EmployerAskRule,
  SuggestionDismissalKind,
  SuggestionRuleKey,
  JobFrameAxis,
  InterviewSlotCancelledBy,
  InterviewSlotCandidateVerdict,
  InterviewSlotEmployerVerdict,
  InterviewSlotResponse,
  InterviewSlotStatus,
  JobContact,
  IssuerTrustLevel,
  JobBriefOrgOverrides,
  MaterialRequestKind,
  JobMaterialStage,
  JobPosting,
  JobExternalPublicationMode,
  JobStaffRole,
  LegalAcceptanceEntrance,
  LegalAcceptanceRealm,
  LegalDocumentKind,
  ContactRequestStage,
  ContactSubject,
  DisclosurePolicy,
  DisclosureSubject,
  IdentityGrantTrigger,
  ContactGrantTrigger,
  MatchRankingEvidence,
  MaterialConsentEventKind,
  MaterialDisclosureAction,
  MaterialDisclosurePolicy,
  MaterialRequestOrigin,
  MaterialRequestResolution,
  MaterialRequestStatus,
  MessageOrigin,
  NameRequestStage,
  NotificationAddressee,
  NotificationChannelName,
  NotificationExternalChannel,
  NotificationKind,
  NotificationPreferenceKind,
  WebhookDeliveryStatus,
  NotificationSubjectKind,
  AgreementAnswer,
  AgreementOrigin,
  OrgBriefDefaultsDoc,
  OrgImportSourceKind,
  OrgMemberRole,
  PrivateConditionClassification,
  PrivateConditionResidueKind,
  PrivateConditionRule,
  Provenance,
  RegistryTrustLevel,
  RequisitionState,
  SharingEndTrigger,
  SupportedLocale,
  TalentPoolKind,
  TalentPoolMemberSource,
  ThreadParticipantRole,
  ThreadTopicKind,
  ThreadWorkStatus,
  UnansweredQuestionSectionId,
  VerificationMethod,
  VerificationState,
  VisibilityLevel,
} from "@matchwire/schema";

/**
 * Embedding width. 1536 = OpenAI text-embedding-3-large default; it is
 * Matryoshka-reducible later. Used by `chunks.embedding` — the ONE vector
 * column retrieval runs on (ADR-0072). This is the single repo-wide source
 * of the dimension; embedders and test helpers import it from here.
 */
export const EMBEDDING_DIMENSIONS = 1536;

/**
 * Indexes — the FK-index convention, in three sentences:
 *
 * 1. Postgres builds no index on a foreign key's referencing column. A table
 *    that grows person × job — the declared set `DELETE_PATH_GROWTH_TABLES`
 *    in `fk-index-coverage.ts` — carries, on every FK column to `persons` or
 *    `jobs`, a non-partial index led by that column, so a person's erasure
 *    (`erasePerson`) and a job's deletion CASCADE through it without a
 *    sequential scan (a partial index leads nothing for the rows its
 *    predicate excludes); the DB-free coverage test fails the PR on a gap.
 * 2. Every other FK column is served by the organization-led composite its
 *    organization-scoped reads use, and the erasure walk accepts a bounded
 *    scan there. Which tables grow is a judgement recorded in the set, not
 *    derived — a new person × job table joins it by hand.
 * 3. A single-column index that is a strict prefix of another btree index on
 *    the same table is not carried (the wider index serves the same
 *    equality), except where every wider index is partial — a partial index
 *    holds only the rows its predicate admits. The same test holds the
 *    prefix class to its declared residue.
 */

/**
 * Row clocks — the timestamps convention, in three sentences:
 *
 * 1. A table whose rows mutate spreads `...timestamps` (`created_at` +
 *    `updated_at`). A table that is insert-only, upsert-only or rewritten by
 *    delete+insert, and every append-only table (`APPEND_ONLY_TABLES`),
 *    spreads `...createdAtOnly` (`created_at` alone); capture tables take
 *    `captureColumns` (`occurred_at` + `created_at`).
 * 2. `updated_at` is advanced by every UPDATE that changes the row's content,
 *    written as updatedAt: sql`now()` (the database clock). The helper
 *    carries no `$onUpdate`: a helper-level hook cannot
 *    express a deliberate hold (`persons.onboarded_at`, whose `updated_at`
 *    is the candidate list's sort key), and drizzle applies it to `update()`
 *    only, never to an upsert's `set`. `new Date()` is not written outside
 *    tests. An UPDATE that deliberately leaves `updated_at` alone says why in
 *    a comment at the call site.
 * 3. An `updated_at` nobody reads is not carried on an insert-only,
 *    upsert-only or delete+insert table — the column comes back when a reader
 *    appears. A table that a plain UPDATE changes keeps its `updated_at`
 *    without a reader, as its row clock.
 */
const timestamps = {
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
};

/** The insert-only / upsert-only / delete+insert shape of {@link timestamps}. */
const createdAtOnly = {
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
};

/**
 * An employer organization — one hiring company in the shared marketplace,
 * not an isolation boundary.
 */
export const organizations = pgTable(
  "organizations",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    name: text("name").notNull(),
    // Organization policy: staff sign-ins must have TOTP registered
    // before company surfaces open (enforced by the staff session gate).
    // Default enforce (secure by default) — an org admin can still
    // opt out via the org settings toggle; existing rows were never
    // backfilled (the migration is SET DEFAULT only).
    requireStaffTwoFactor: boolean("require_staff_two_factor").notNull().default(true),
    /**
     * When this organization first put any job on the market. Written once, by the trigger on `jobs`.
     * Null means no publication yet, or unknown when `publication_history_known` is false.
     */
    firstPublicationAt: timestamp("first_publication_at", { withTimezone: true }),
    /** The job of that first publication. No foreign key, so the ID remains after the job is deleted. */
    firstPublicationJobId: uuid("first_publication_job_id"),
    /**
     * True if the database has watched this organization's publications since the row was inserted. False
     * marks a row older than the record: its first publication stays unknown.
     */
    publicationHistoryKnown: boolean("publication_history_known").notNull().default(true),
    /**
     * The stage of a selection at which matchwire asks a candidate for the name on
     * this organization's behalf (ADR-0163). Null asks only at the offer. The value
     * only files a sharing request: it opens nothing, and no posting, selection step
     * or eligibility rule reads it. Written only by `setSharingRequestStages`.
     */
    nameRequestStage: text("name_request_stage").$type<NameRequestStage>(),
    /**
     * The same for contact details: one stage for the email address and the phone
     * number. Null asks only when an interview is confirmed.
     */
    contactRequestStage: text("contact_request_stage").$type<ContactRequestStage>(),
    ...timestamps,
  },
  // The organization IS the organization: visible only to itself.
  (table) => [
    // Trigram acceleration for the registered-name search choke's substring
    // ILIKE (`searchOrganizations`) — the pg_trgm extension is already on.
    index("organizations_name_trgm_idx").using("gin", sql`${table.name} gin_trgm_ops`),
    // Core-equality narrowing for the certain-match binding at refusal add
    // time: SQL narrows by `mw_company_name_core`, TypeScript
    // finishes form agreement on the few candidates. Never a search surface.
    index("organizations_name_core_idx").on(sql`mw_company_name_core(${table.name})`),
    check(
      "organizations_first_publication_known_check",
      sql`${table.publicationHistoryKnown} OR ${table.firstPublicationAt} IS NULL`,
    ),
    check(
      "organizations_first_publication_pair_check",
      sql`(${table.firstPublicationAt} IS NULL) = (${table.firstPublicationJobId} IS NULL)`,
    ),
    check(
      "organizations_name_request_stage_check",
      sql`${table.nameRequestStage} IS NULL OR ${table.nameRequestStage} IN ('match', 'scheduling', 'interview_passed')`,
    ),
    check(
      "organizations_contact_request_stage_check",
      sql`${table.contactRequestStage} IS NULL OR ${table.contactRequestStage} IN ('match', 'scheduling')`,
    ),
  ],
);

/**
 * Only `org-known-names.ts` may change these names. Adding or removing a name must not
 * retroactively change existing refusals. Check declared names during registration and
 * rename. Bind only certain results and keep suggestions separate (ADR-0203).
 */
export const organizationKnownNames = pgTable(
  "organization_known_names",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    /** The declared name, verbatim as the organization wrote it (trimmed at the boundary). */
    name: text("name").notNull(),
    ...createdAtOnly,
  },
  (table) => [
    // One declaration per spelling identity within an organization
    // (`mw_company_name_key` — the same fold the refusal name backstop uses):
    // the choke folds duplicates to a no-op, this index stops a same-key
    // double insert racing past it.
    uniqueIndex("organization_known_names_key_unique").on(
      table.organizationId,
      sql`mw_company_name_key(${table.name})`,
    ),
    // Core-equality narrowing for the add-time certain match, mirroring
    // `organizations_name_core_idx` — the binding probe now spans both.
    index("organization_known_names_core_idx").on(sql`mw_company_name_core(${table.name})`),
    // Trigram acceleration for the search choke's substring ILIKE, mirroring
    // `organizations_name_trgm_idx` — the search lane now spans both.
    index("organization_known_names_name_trgm_idx").using("gin", sql`${table.name} gin_trgm_ops`),
  ],
);

/**
 * A human. The single owner of PII (name/email/resume). `subjectToken` is the
 * ONLY handle the append-only capture layer may use — deliberately distinct
 * from `id` so erasing the person destroys the token↔person mapping and
 * capture rows become unlinkable pseudonymous events (see `deletePerson`).
 */
export const persons = pgTable(
  "persons",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    subjectToken: uuid("subject_token").defaultRandom().notNull().unique(),
    name: text("name").notNull(),
    email: text("email"),
    /**
     * The person's IANA time zone is a setting, not part of the profile contract
     * (never inside `resume`; no CANDIDATE_PROFILE_VERSION bump). NULL = the
     * display layer infers from the device. Validated at the write choke
     * point (`setPersonTimeZone`) with `timeZoneSchema`.
     */
    timeZone: text("time_zone"),
    /**
     * Explicit recipient locale is an erasable person setting, not
     * profile/capture. Workers re-read it at send time; en is the product
     * default for existing and newly-created people (ADR-0099).
     */
    locale: text("locale").notNull().default("en"),
    /**
     * Interview lead time, value half of the `{value, unit}`
     * pair: how far ahead a proposed interview slot must start for the
     * person's own screen to offer it as a choice while they have availability
     * registered (the calendar hatches the period before that). Display only —
     * it refuses no accept: the person's
     * hand and their agent answer through the same choke with the same
     * meaning. The entrusted coordinator answers only the slots that screen
     * offers — on or after the boundary AND inside the registered
     * availability, drawn in `time_zone` (UTC when unset) — a selection
     * predicate, never a refusal. Both columns NULL = unset (readers apply
     * the product default of 1 day). A setting, not part of the profile
     * contract (never inside `resume`; no CANDIDATE_PROFILE_VERSION bump).
     * Validated at the write choke point (`setPersonInterviewLeadTime`) with
     * `interviewLeadTimeSchema`; the CHECKs mirror it.
     */
    interviewLeadTimeValue: integer("interview_lead_time_value"),
    /**
     * Interview lead time, unit half of the `{value, unit}`
     * pair: 'day' counts calendar days in the person's time zone (the
     * boundary lands on a local midnight), 'hour' counts rolling hours from
     * now. Always set and cleared together with the value column.
     */
    interviewLeadTimeUnit: text("interview_lead_time_unit"),
    /**
     * When the person completed the first-run onboarding. This is a setting, not part of the profile contract
     * (never inside `resume`; no CANDIDATE_PROFILE_VERSION bump). NULL means not yet onboarded (the
     * redirect-guard chain pulls them into the linear profile→conditions→ready flow). Set once, idempotently,
     * at the write choke point (`markPersonOnboarded`) when the person selects Home on `/ready`; the
     * first-pass time is preserved.
     */
    onboardedAt: timestamp("onboarded_at", { withTimezone: true }),
    /**
     * Stored-object key of the person's avatar ORIGINAL — a setting, not part
     * of the profile contract (never inside `resume`; no
     * CANDIDATE_PROFILE_VERSION bump). The stored bytes are client-produced
     * and are delivered back to their owner ONLY (ADR-0157); employer-facing
     * surfaces presign `avatar_display_ref` instead (ADR-0158). NULL = the
     * initials chip. Swapped atomically at the write choke point
     * (`setPersonAvatarRef`) with `avatarRefSchema`; erasure deletes the named
     * objects fail-closed (`erasePerson`).
     */
    avatarRef: text("avatar_ref"),
    /**
     * Stored-object key of the WORKER-generated display raster
     * (`person_avatar:render_display` — a square JPEG re-encode of
     * `avatar_ref`), the ONLY avatar object employer-facing surfaces may
     * presign (ADR-0158). Cleared in the SAME transaction as every
     * `avatar_ref` swap, so non-NULL always means "derived from the current
     * original"; NULL = the initials chip (render pending, spent, or no
     * avatar). Written only by the settle choke (`setPersonAvatarDisplayRef`).
     */
    avatarDisplayRef: text("avatar_display_ref"),
    /**
     * Verified phone number in E.164 — the account's ONE number (D-011), a
     * setting, not part of the profile contract (never inside `resume`; no
     * CANDIDATE_PROFILE_VERSION bump). Only a completed 6-digit SMS
     * verification writes it (D-008) at the write choke
     * (`phone-verification.ts`); in-flight numbers live in
     * `phone_verification_requests` only. NULL = no number registered.
     */
    phone: text("phone"),
    /**
     * Whether the number may be used as a contact channel (true) or is
     * auth-only (false). The value is the entry lane's declaration (D-012),
     * applied atomically when verification consumes; promotable to true
     * later without re-verification (D-018).
     */
    phoneContactUse: boolean("phone_contact_use").notNull().default(false),
    /** Canonical profile contract negotiated by the candidate AI. */
    resume: jsonb("resume").$type<CandidateProfile>().notNull(),
    ...timestamps,
  },
  (table) => [
    // Keystone length backstops (ADR-0153): 254 = EMAIL_MAX_LENGTH (RFC 5321
    // practical ceiling), 35 = BCP 47 practical tag ceiling, 64 = IANA time
    // zone name ceiling. Free-text columns carry no CHECK — the write
    // boundary owns them.
    check("persons_email_length_check", sql`char_length(${table.email}) <= 254`),
    check("persons_locale_length_check", sql`char_length(${table.locale}) <= 35`),
    check("persons_time_zone_length_check", sql`char_length(${table.timeZone}) <= 64`),
    // Interview lead time: the pair lives and dies together, and
    // the unit vocabulary + per-unit ceilings mirror `interviewLeadTimeSchema`
    // (14 days ≙ 336 hours).
    check(
      "persons_interview_lead_time_pair_check",
      sql`(${table.interviewLeadTimeValue} IS NULL) = (${table.interviewLeadTimeUnit} IS NULL)`,
    ),
    check(
      "persons_interview_lead_time_unit_check",
      sql`${table.interviewLeadTimeUnit} IS NULL OR ${table.interviewLeadTimeUnit} IN ('day', 'hour')`,
    ),
    check(
      "persons_interview_lead_time_value_check",
      sql`${table.interviewLeadTimeValue} IS NULL OR (${table.interviewLeadTimeValue} >= 0 AND ((${table.interviewLeadTimeUnit} = 'day' AND ${table.interviewLeadTimeValue} <= 14) OR (${table.interviewLeadTimeUnit} = 'hour' AND ${table.interviewLeadTimeValue} <= 336)))`,
    ),
    // Phone: 16 = "+" + 15 E.164 digits (the write boundary owns the format).
    check("persons_phone_length_check", sql`char_length(${table.phone}) <= 16`),
    // Service-global: a person exists once in the shared marketplace, so one
    // email identifies at most one person. Both auth realms anchor the same
    // row via `person_id`, and their `*_auth_users.email` uniques are already
    // global. Multiple NULL emails are allowed.
    unique("persons_email_unique").on(table.email),
    // Serves the ADR-0100 paged/keyset list order (`updated_at DESC, id ASC`),
    // its OR-form continuation predicate, and the legacy list's sort.
    index("persons_updated_at_id_idx").on(table.updatedAt.desc(), table.id),
    // Three additive ADR-0100 expression/GIN
    // indexes serving the pushed facet predicates — expressions mechanically
    // mirror `candidateProfileFilterConditions` (candidate-profile.ts), and
    // the planner-proof tests hold the two in agreement (EXPLAIN over the
    // SAME fragments must use these indexes). No column change (ADR-0064).
    // skills all-of: GIN array ops over the migration-0075 normalized
    // extraction (NFKC + lower + whitespace strip + katakana→hiragana, the
    // `normalizeSkillTerm` twin) serves `@>`.
    index("persons_skill_names_idx").using("gin", sql`mw_normalized_skill_names(resume)`),
    // Company-name containment (the 0075 mirror over `work[].name`, same
    // fold): serves the `company_terms` census probe's `@>` (ADR-0155).
    index("persons_company_names_idx").using("gin", sql`mw_normalized_company_names(resume)`),
    // Certificate-name containment (the 0075 mirror over
    // `certificates[].name`, same fold): serves the `cert_terms` census
    // probe's `@>` (ADR-0155).
    index("persons_certificate_names_idx").using(
      "gin",
      sql`mw_normalized_certificate_names(resume)`,
    ),
    // desiredLocation any-overlap: GIN jsonb_ops serves `?|`.
    index("persons_desired_locations_idx").using("gin", sql`(resume -> 'desiredLocations')`),
    // Desired-occupation containment: GIN jsonb_ops serves `@>` predicates over canonical entries (codes are
    // predicate-only, ADR-0072/0104; same 0033 posture: additive, non-CONCURRENTLY).
    index("persons_desired_occupations_idx").using("gin", sql`(resume -> 'desiredOccupations')`),
    // mobility any-of: partial btree gated exactly like the predicate's
    // CONSTANT openToWork expression, so predicate implication is provable.
    index("persons_mobility_open_idx")
      .on(sql`(resume ->> 'mobility')`)
      .where(sql`(resume ->> 'openToWork')::boolean`),
  ],
);

/**
 * Canonical company profile storage — intro / facts / links, ONE row per organization
 * (`UNIQUE(organization_id)`), the jsonb contract pattern of `persons.resume` / `jobs.posting`. Written ONLY through
 * `saveCompanyProfile` (`company-profile.ts`, CHOKE_WRITE_PROTECTION per ADR-0101). Mutable business data,
 * deliberately NOT capture — no append-only trigger; no person-referencing columns (erasure posture
 * `no_person_data`, the `organizations` stance). The organization's legal title stays on `organizations` and is
 * never duplicated here.
 */
export const organizationProfiles = pgTable("organization_profiles", {
  id: uuid("id").primaryKey().defaultRandom(),
  organizationId: uuid("organization_id")
    .notNull()
    .unique()
    .references(() => organizations.id, { onDelete: "cascade" }),
  /**
   * Canonical company profile parsed at the choke point. The row exists only
   * once a profile was saved — `getCompanyProfile` reads "no row" as "no profile".
   */
  profile: jsonb("profile").$type<CompanyProfile>().notNull(),
  /**
   * Optimistic-lock counter over the whole document: 1 on the first save,
   * +1 on every later save. An editing surface passes the version it read as
   * `expectedVersion` to `saveCompanyProfile`, and a different current
   * version refuses `profile_moved` with zero writes — the
   * `organization_brief_defaults.version` stance without the snapshot table
   * (nothing pins to a company-profile version).
   */
  version: integer("version").notNull().default(1),
  ...createdAtOnly,
});

/**
 * Org membership (ADR-0091): which persons form the organization's team,
 * and with which role — `admin` / `member` / `evaluator`, the three values
 * of `ORG_MEMBER_ROLES` in `packages/schema/src/org-membership.ts` (ADR-0091,
 * ADR-0181; the Zod enum at the choke points is the only validator, no PG
 * enum type). One membership per person
 * (`UNIQUE(organization_id, person_id)`); role changes are in-place updates,
 * removal is DELETE — mutable relation, deliberately NOT capture (the
 * `subscriptions` reasoning, ADR-0068): the person FK CASCADE sweeps the
 * membership on erasure, and role-change history is an EE audit concern.
 */
export const orgMemberships = pgTable(
  "org_memberships",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    personId: uuid("person_id")
      .notNull()
      .references(() => persons.id, { onDelete: "cascade" }),
    role: text("role").$type<OrgMemberRole>().notNull(),
    /**
     * Staff onboarding completion — the employer mirror of
     * `persons.onboarded_at`. NULL = the member has not walked their
     * onboarding steps yet (the shell gate keeps them on the linear
     * flow); set idempotently by the ONE writer `markStaffOnboarded`
     * (org.ts — the `markPersonOnboarded` posture). Born as
     * `ready_seen_at` (0057, backfilled `now()` for pre-existing
     * members); renamed when completion moved from the ready-page view
     * to the explicit footer POST.
     */
    onboardedAt: timestamp("onboarded_at", { withTimezone: true }),
    ...timestamps,
  },
  (table) => [
    unique("org_memberships_organization_id_person_id_unique").on(
      table.organizationId,
      table.personId,
    ),
    // organization_id-leading index = the unique above; no extra index needed.
  ],
);

/**
 * A company's job posting — the anchor the employer side hangs off: requisitions,
 * briefs, staff assignments, target pools, assessments, fit reports and interview
 * slots (through the candidacy) all key on it. `posting` holds the canonical advertised contract, snapshotted
 * per edit into `job_versions` — the record an Employment Security Act
 * accurate-representation dispute is settled against. Two orthogonal visibility
 * axes and no status column: `published_at` decides whether the market sees the
 * posting at all (ADR-0082) and `assignee_only` decides which staff do
 * (ADR-0149), while hiring state belongs to the ADR-0066 requisition lifecycle.
 * The organization's private side — the registered conditions matching runs on
 * (`job_conditions`) and the brief its own agent talks from (`job_briefs`) — is
 * physically elsewhere by construction; this row is the published face. Mutable,
 * erasable business data, deliberately NOT capture; erasure posture `no_person_data`.
 */
export const jobs = pgTable(
  "jobs",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    /**
     * The organization that owns this posting. A duplicate employer column
     * once provisioned for agency / sub-organization posting never diverged
     * and was dropped; reintroducing that split is an additive column.
     */
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    title: text("title").notNull(),
    /** Canonical posting contract negotiated by the company AI. */
    posting: jsonb("posting").$type<JobPosting>().notNull(),
    /**
     * Published ⇔ non-null (ADR-0082): a visibility fact, not a status enum — no stored state vocabulary
     * competing with the ADR-0066 requisition lifecycle. The timestamp records when the advertised conditions
     * went live for accurate-representation accountability. Drafts (`NULL`) are invisible to matching:
     * `reindexJob`
     * converges their chunks to zero.
     */
    publishedAt: timestamp("published_at", { withTimezone: true }),
    /**
     * When the job first went on the market (ADR-0082). A trigger copies `published_at` here once, and
     * editing, withdrawal and republication leave it alone. Null means never published, or unknown when
     * `publication_history_known` is false.
     */
    firstPublishedAt: timestamp("first_published_at", { withTimezone: true }),
    /**
     * True if the database has watched this job's publications since the row was inserted. False marks a
     * row older than the record: its first publication stays unknown.
     */
    publicationHistoryKnown: boolean("publication_history_known").notNull().default(true),
    /**
     * Staff-side confidentiality (ADR-0149): `true` hides the job's very
     * existence from every staff face except the job's own assignees
     * (`job_staff_assignments` × active membership, both roles equal) —
     * admins included, with the assignee-orphan escheat as the only
     * recovery window. The ONE read predicate is `jobStaffVisibilitySql`;
     * the ONE toggle writer is `setJobAssigneeOnly`. Orthogonal to
     * `published_at`: the market (candidate) side never sees this axis.
     */
    assigneeOnly: boolean("assignee_only").notNull().default(false),
    ...timestamps,
  },
  (table) => [
    index("jobs_organization_id_idx").on(table.organizationId),
    unique("jobs_id_organization_id_unique").on(table.id, table.organizationId),
    // job posting occupation containment: GIN jsonb_ops serves `@>` predicates over canonical entries (the
    // persons desired-occupations twin; additive, non-CONCURRENTLY — 0033 posture).
    index("jobs_occupations_idx").using("gin", sql`(posting -> 'occupations')`),
    // Normalized listed-skill containment for the search band's skills condition (ADR-0242): GIN array_ops
    // over the SQL function's text[] serves `@>` — the persons_skill_names_idx twin on the job side
    // (the function is created by migration 0240, outside this schema; additive, non-CONCURRENTLY).
    index("jobs_skill_names_idx").using("gin", sql`mw_normalized_job_skill_names(posting)`),
    check(
      "jobs_first_published_known_check",
      sql`${table.publicationHistoryKnown} OR ${table.firstPublishedAt} IS NULL`,
    ),
  ],
);

/**
 * Full posting snapshots, one row per version: the append-only history of ADVERTISED working conditions —
 * exactly the record that Employment Security Act accurate-representation disputes need — and the
 * optimistic-concurrency
 * token for saves. Mirrors `profile_versions`: append-only by write discipline (no `updatedAt`) but DELETABLE —
 * erasure follows the job (ON DELETE CASCADE), unlike the capture layer.
 */
export const jobVersions = pgTable(
  "job_versions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    jobId: uuid("job_id")
      .notNull()
      .references(() => jobs.id, { onDelete: "cascade" }),
    version: integer("version").notNull(),
    posting: jsonb("posting").$type<JobPosting>().notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    unique("job_versions_job_id_version_unique").on(table.jobId, table.version),
    index("job_versions_organization_id_idx").on(table.organizationId),
  ],
);

/**
 * Explicit external-publication permission, independent of market visibility.
 * Absence means market-only/version 0; the migration backfills nothing, and only
 * the grant/withdraw choke pair (`job-external-publication.ts`) changes a row.
 * Original employer, first delivery, content delivery and expiry dates are
 * independent facts. Org-owned business data survives person erasure and dies
 * with its job; this is not capture (ADR-0082).
 */
export const jobExternalPublications = pgTable(
  "job_external_publications",
  {
    jobId: uuid("job_id").primaryKey(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    mode: text("mode").$type<JobExternalPublicationMode>().notNull().default("market-only"),
    version: integer("version").notNull().default(0),
    policyVersion: integer("policy_version"),
    originalPublishedAt: timestamp("original_published_at", { withTimezone: true }),
    firstPublishedAt: timestamp("first_published_at", { withTimezone: true }),
    contentUpdatedAt: timestamp("content_updated_at", { withTimezone: true }),
    validThrough: timestamp("valid_through", { withTimezone: true }),
    stopReason: text("stop_reason", { enum: ["withdrawn"] }),
  },
  (table) => [
    foreignKey({
      columns: [table.jobId, table.organizationId],
      foreignColumns: [jobs.id, jobs.organizationId],
      name: "job_external_publications_owner_fk",
    }).onDelete("cascade"),
    index("job_external_publications_organization_id_idx").on(table.organizationId),
    check("job_external_publications_version_check", sql`${table.version} >= 0`),
    check(
      "job_external_publications_mode_check",
      sql`${table.mode} IN (${sql.raw(jobExternalPublicationModeSchema.options.map((mode) => `'${mode}'`).join(", "))})`,
    ),
    check(
      "job_external_publications_policy_check",
      sql`${table.policyVersion} = ${sql.raw(String(JOB_EXTERNAL_PUBLICATION_POLICY_VERSION))}`,
    ),
    check("job_external_publications_stop_check", sql`${table.stopReason} = 'withdrawn'`),
    check(
      "job_external_publications_indexable_check",
      sql`${table.mode} <> 'indexable' OR (${table.originalPublishedAt} IS NOT NULL
        AND ${table.validThrough} IS NOT NULL AND ${table.policyVersion} IS NOT NULL)`,
    ),
  ],
);

/**
 * Deletable history of external-permission changes, unique per job/version:
 * the grant/withdraw choke appends the row of each new permission version in
 * the same transaction as the version bump (`job-external-publication.ts`).
 * Attribution preserves only the authority callback's pseudonymous subject,
 * kind and nonsecret internal references. No person, credential or client FK:
 * staff erasure and credential cleanup do not rewrite history. The job's
 * deletion cascades; this is business history, not capture (ADR-0082).
 */
export const jobExternalPublicationChanges = pgTable(
  "job_external_publication_changes",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    jobId: uuid("job_id").notNull(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    version: integer("version").notNull(),
    postingVersion: integer("posting_version").notNull(),
    policyVersion: integer("policy_version").notNull(),
    operation: text("operation", { enum: ["grant", "withdraw"] }).notNull(),
    changedAt: timestamp("changed_at", { withTimezone: true }).defaultNow().notNull(),
    subjectToken: uuid("subject_token").notNull(),
    actorKind: text("actor_kind", { enum: ["ui", "api", "oauth"] }).notNull(),
    credentialId: uuid("credential_id"),
    clientId: text("client_id"),
  },
  (table) => [
    foreignKey({
      columns: [table.jobId, table.organizationId],
      foreignColumns: [jobs.id, jobs.organizationId],
      name: "job_external_publication_changes_owner_fk",
    }).onDelete("cascade"),
    unique("job_external_publication_changes_job_version_unique").on(table.jobId, table.version),
    index("job_external_publication_changes_org_idx").on(table.organizationId),
    check("job_external_publication_changes_version_check", sql`${table.version} > 0`),
    check("job_external_publication_changes_posting_check", sql`${table.postingVersion} > 0`),
    check(
      "job_external_publication_changes_policy_check",
      sql`${table.policyVersion} = ${sql.raw(String(JOB_EXTERNAL_PUBLICATION_POLICY_VERSION))}`,
    ),
    check(
      "job_external_publication_changes_operation_check",
      sql`${table.operation} IN ('grant', 'withdraw')`,
    ),
    check(
      "job_external_publication_changes_attribution_check",
      sql`
      (${table.actorKind} = 'ui' AND ${table.credentialId} IS NULL AND ${table.clientId} IS NULL)
      OR (${table.actorKind} = 'api' AND ${table.credentialId} IS NOT NULL AND ${table.clientId} IS NULL)
      OR (${table.actorKind} = 'oauth' AND ${table.credentialId} IS NOT NULL AND ${table.clientId} IS NOT NULL)`,
    ),
    check(
      "job_external_publication_changes_client_check",
      sql`char_length(${table.clientId}) BETWEEN 1 AND 2048`,
    ),
  ],
);

/**
 * The versioned publication outbox — the job's public URL lifecycle as a per-job
 * monotone event series for the delivery adapters (Google, IndexNow) to read.
 * Every choke that changes an input of the ONE public judgement (`getPublicJobFace`)
 * appends one row in its own transaction through `job-publication-outbox.ts`, the
 * expiry sweep appends the reached deadlines, and the deletion tombstone trigger
 * appends the last word after `jobs` loses a row. `kind` states what the URL IS at
 * that instant (`updated` = public now, `removed` = not public now), never a state
 * name. No FK to `jobs` on purpose: a deleted job's tombstone
 * must survive it. The organization FK cascades like every org-attributed
 * table's (the organization ruling admits no third category): an
 * organization's deletion takes its URLs' history with it. No person, body, contact or attribution —
 * ids, versions and instants only.
 * `public_version` is the per-job order: the delivery side reads each job's
 * newest version and reconciles it with `job_publication_deliveries`, so an
 * older version is never a candidate. Global `id` orders the candidates
 * (oldest first) and is never a cursor.
 */
export const jobPublicationOutbox = pgTable(
  "job_publication_outbox",
  {
    id: bigint("id", { mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
    /** No FK to `jobs` on purpose: the deletion tombstone must outlive its job. */
    jobId: uuid("job_id").notNull(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    publicVersion: integer("public_version").notNull(),
    kind: text("kind").$type<JobPublicationEventKind>().notNull(),
    occurredAt: timestamp("occurred_at", { withTimezone: true })
      .default(sql`clock_timestamp()`)
      .notNull(),
  },
  (table) => [
    unique("job_publication_outbox_job_version_unique").on(table.jobId, table.publicVersion),
    // The delivery side's read of each job's newest version: every column
    // that read selects is a key here, so all-visible pages need no table visit.
    index("job_publication_outbox_newest_idx").on(
      table.jobId,
      table.publicVersion,
      table.id,
      table.kind,
      table.organizationId,
    ),
    check("job_publication_outbox_version_check", sql`${table.publicVersion} > 0`),
    check(
      "job_publication_outbox_kind_check",
      sql`${table.kind} IN (${sql.raw(jobPublicationEventKindSchema.options.map((kind) => `'${kind}'`).join(", "))})`,
    ),
  ],
);

const quotedOptions = (options: readonly string[]) =>
  sql.raw(options.map((option) => `'${option}'`).join(", "));

/**
 * The delivery receipts — what one destination (Google's Indexing API,
 * IndexNow) was told about one `public_version` of one job URL. One row per
 * (destination, job, version), so each destination keeps its own record and
 * neither reads the other's. `status` is where the receipt stands and
 * `last_outcome` what the last attempt met; `accepted` means the destination
 * took the notification, never that anything was indexed or removed. No FK to
 * `jobs`, like the outbox it reconciles against: a receipt for a deleted job's
 * tombstone must be writable. The organization FK cascades (the organization
 * ruling). No URL, body, person, key, token or response body — ids, a
 * version, vocabulary words, a count and instants only.
 * Written ONLY through `job-publication-delivery.ts`; nothing in the product
 * reads it.
 */
export const jobPublicationDeliveries = pgTable(
  "job_publication_deliveries",
  {
    destination: text("destination").$type<JobPublicationDeliveryDestination>().notNull(),
    /** No FK to `jobs` on purpose: a tombstone's receipt outlives its job. */
    jobId: uuid("job_id").notNull(),
    publicVersion: integer("public_version").notNull(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    /** What the notification said about the URL, decided from the read at the attempt. */
    notification: text("notification").$type<JobPublicationDeliveryNotification>().notNull(),
    status: text("status").$type<JobPublicationDeliveryStatus>().notNull(),
    lastOutcome: text("last_outcome").$type<JobPublicationDeliveryOutcome>(),
    attempts: integer("attempts").default(0).notNull(),
    /** Set exactly while `pending`: the DB-clock instant the next attempt may start. */
    nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true }),
    /** Set exactly when `accepted`. */
    acceptedAt: timestamp("accepted_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .default(sql`clock_timestamp()`)
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .default(sql`clock_timestamp()`)
      .notNull(),
  },
  (table) => [
    primaryKey({
      name: "job_publication_deliveries_pk",
      columns: [table.destination, table.jobId, table.publicVersion],
    }),
    index("job_publication_deliveries_org_idx").on(table.organizationId),
    // The quota count: one destination's acceptances since an instant.
    index("job_publication_deliveries_accepted_idx")
      .on(table.destination, table.acceptedAt)
      .where(sql`${table.status} = 'accepted'`),
    // The waiting set: small, and read by status summaries and the cooldown.
    index("job_publication_deliveries_pending_idx")
      .on(table.destination, table.nextAttemptAt)
      .where(sql`${table.status} = 'pending'`),
    check("job_publication_deliveries_version_check", sql`${table.publicVersion} > 0`),
    check("job_publication_deliveries_attempts_check", sql`${table.attempts} >= 0`),
    check(
      "job_publication_deliveries_destination_check",
      sql`${table.destination} IN (${quotedOptions(jobPublicationDeliveryDestinationSchema.options)})`,
    ),
    check(
      "job_publication_deliveries_notification_check",
      sql`${table.notification} IN (${quotedOptions(jobPublicationEventKindSchema.options)})`,
    ),
    check(
      "job_publication_deliveries_status_check",
      sql`${table.status} IN (${quotedOptions(jobPublicationDeliveryStatusSchema.options)})`,
    ),
    check(
      "job_publication_deliveries_outcome_check",
      sql`${table.lastOutcome} IN (${quotedOptions(jobPublicationDeliveryOutcomeSchema.options)})`,
    ),
    check(
      "job_publication_deliveries_pending_check",
      sql`(${table.status} = 'pending') = (${table.nextAttemptAt} IS NOT NULL)`,
    ),
    check(
      "job_publication_deliveries_accepted_check",
      sql`(${table.status} = 'accepted') = (${table.acceptedAt} IS NOT NULL)`,
    ),
  ],
);

/**
 * Private per-job brief for the organization's agent: meet criteria, decline criteria,
 * salary latitude, and job-specific talking points. ONE row per job
 * (`UNIQUE(job_id)`, the upsert conflict target), with four nullable free-text
 * columns (the `JOB_BRIEF_FIELDS` of `packages/schema/src/job-brief.ts`). The
 * fields are deliberately unstructured because only the organization's
 * agent reads them; they are never published, matched, shown to candidates, or
 * projected into chunks. Written ONLY through `saveJobBrief`
 * (`job-briefs.ts`, CHOKE_WRITE_PROTECTION per ADR-0101). Mutable business
 * data, deliberately NOT capture — no append-only trigger and no
 * person-referencing columns (erasure posture `no_person_data`). The row dies
 * with its job (FK CASCADE). Keeping it physically separate from the public
 * `jobs.posting` and `job_versions` contract IS the disclosure boundary.
 */
export const jobBriefs = pgTable(
  "job_briefs",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    jobId: uuid("job_id")
      .notNull()
      .unique()
      .references(() => jobs.id, { onDelete: "cascade" }),
    /** Meet criteria — whom the company decides to meet (free text). */
    meetCriteria: text("meet_criteria"),
    /** Decline criteria — what makes the company decline (free text). */
    declineCriteria: text("decline_criteria"),
    /** Salary latitude — the real latitude beyond the advertised range (free text). */
    salaryLatitude: text("salary_latitude"),
    /** Job-specific talking points for the agent to emphasize in the conversation (free text). */
    talkingPoints: text("talking_points"),
    /**
     * A change to the composed brief invalidates its criteria. Advance the version and
     * append its version row atomically only when effective content changes.
     */
    version: integer("version").notNull().default(1),
    /**
     * The org-defaults version this job CONFIRMED: the effective
     * brief composes with exactly this version's snapshot, so an org-side
     * save never silently reaches this job. 0 = composed with the empty
     * document (organization had no defaults when the brief was born).
     * Moved ONLY by `adoptOrgBriefDefaults`.
     */
    orgDefaultsVersion: integer("org_defaults_version").notNull().default(0),
    /**
     * This job's deviation-only override set: org row id →
     * replace/suppress, parsed at the choke both ways. Inheritance is
     * absence; '{}' = full inheritance.
     */
    orgOverrides: jsonb("org_overrides")
      .$type<JobBriefOrgOverrides>()
      .notNull()
      .default(sql`'{}'::jsonb`),
    ...timestamps,
  },
  (table) => [index("job_briefs_organization_id_idx").on(table.organizationId)],
);

/**
 * The organization's registered JOB conditions (product canon §2): one row per condition the
 * staff wrote for ONE posting, in the candidate side's private-condition row shape — `text` exactly as
 * written, a display `position`, the closed `classification`, the
 * `enabled` switch and, exactly for `auto`, one compiled rule that rejects (`jobConditionRuleSchema`). The
 * row is classified ONCE at save time (ADR-0167); matching runs only the deterministic rule, never the
 * text. Organization-attributed business data about the seat (`organization_id` NOT NULL, dies with
 * its job — FK CASCADE); no person axis (`no_person_data`). The rows live OUTSIDE `jobs.posting` by
 * construction: no candidate-facing projection, no chunk and no public posting reaches them (the
 * `job_briefs` disclosure boundary). Written ONLY through `packages/db/src/job-conditions.ts`
 * (ADR-0101 registration). For staff comparisons, `listJobConditionRows` checks the organization
 * and staff viewer before returning all rows in display order, including paused conditions and
 * those without an automatic rule. When matching people to a published job, the engine uses
 * `jobConditionRejectSql` in `match-eligibility.ts` to exclude a pair only when an enabled
 * automatic rejection rule definitely applies.
 */
export const jobConditions = pgTable(
  "job_conditions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    jobId: uuid("job_id")
      .notNull()
      .references(() => jobs.id, { onDelete: "cascade" }),
    /** The condition exactly as the staff wrote it — bounded by `jobConditionTextSchema` at the choke point. */
    text: text("text").notNull(),
    /** Stable display order within the job's list (append order; not renumbered on delete). */
    position: integer("position").notNull(),
    // Mirrors `jobConditionClassificationSchema` (the candidate side's vocabulary by identity).
    classification: text("classification").$type<JobConditionClassification>().notNull(),
    /** Meaningful on `auto` rows only: OFF pauses the rule (kept, not executed). A staff-added row starts `true`. */
    enabled: boolean("enabled").notNull(),
    /** The compiled deterministic rule — present exactly when `classification = 'auto'`. Mirrors `jobConditionRuleSchema`. */
    rule: jsonb("rule").$type<JobConditionRule>(),
    ...timestamps,
  },
  (table) => [
    index("job_conditions_organization_id_job_id_idx").on(table.organizationId, table.jobId),
    // Delete-path leading index for the `jobs` FK (a job's deletion cascades through its rows).
    index("job_conditions_job_id_idx").on(table.jobId),
    check(
      "job_conditions_classification_check",
      sql`${table.classification} IN ('auto', 'protected', 'unsupported', 'subjective', 'ambiguous')`,
    ),
    check("job_conditions_text_length_check", sql`char_length(${table.text}) <= 256`),
    check(
      "job_conditions_rule_auto_check",
      sql`(${table.classification} = 'auto') = (${table.rule} IS NOT NULL)`,
    ),
  ],
);

/**
 * One row per version of a job's private brief. The row records when that
 * version was saved and holds none of its text: `job_briefs` keeps the
 * current brief, and a past version cannot be read back. The daily revision
 * scan reads the current version's `created_at` as its anchor.
 * Append-only by write discipline (no `updatedAt`, writes only through the
 * real-change arms of `job-briefs.ts`) but DELETABLE — erasure follows the
 * job (ON DELETE CASCADE), unlike the capture layer; deliberately NO
 * `forbid_mutation` trigger, so this table is NOT in the capture-partition
 * universe. Same disclosure boundary as `job_briefs`: never published,
 * never matched, never shown to candidates, never projected into chunks.
 */
export const jobBriefVersions = pgTable(
  "job_brief_versions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    jobId: uuid("job_id")
      .notNull()
      .references(() => jobs.id, { onDelete: "cascade" }),
    version: integer("version").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    unique("job_brief_versions_job_id_version_unique").on(table.jobId, table.version),
    index("job_brief_versions_organization_id_idx").on(table.organizationId),
  ],
);

/**
 * Organization-wide brief defaults: ONE versioned row document per
 * organization — the company's shared judgment principles every job brief
 * inherits at its CONFIRMED version (`job_briefs.org_defaults_version`).
 * Written ONLY through `saveOrgBriefDefaults` (`org-brief-defaults.ts`,
 * CHOKE_WRITE_PROTECTION per ADR-0101) behind the same ADR-0146 lexicon as
 * the brief itself. Mutable org configuration, deliberately NOT capture — no
 * append-only trigger, no person-referencing columns (erasure posture
 * `no_person_data`, the `organizations` stance). Same
 * disclosure boundary as `job_briefs`: agent-only judgment material, never
 * published, matched, shown to candidates, or projected into chunks.
 */
export const organizationBriefDefaults = pgTable("organization_brief_defaults", {
  id: uuid("id").primaryKey().defaultRandom(),
  organizationId: uuid("organization_id")
    .notNull()
    .unique()
    .references(() => organizations.id, { onDelete: "cascade" }),
  /** The row document parsed at the choke in BOTH directions. */
  doc: jsonb("doc").$type<OrgBriefDefaultsDoc>().notNull(),
  /**
   * The defaults version counter: bumped ONLY on a real document change,
   * with an `organization_brief_default_versions` snapshot in the same
   * transaction (the `job_briefs.version` regime). No row = version 0 = the
   * empty document.
   */
  version: integer("version").notNull().default(1),
  ...createdAtOnly,
});

/**
 * Full org-defaults snapshots, one row per version, each with the whole org
 * document, so pinned composition and the recheck diff can always resolve
 * exactly what version {n} said. Append-only by write discipline (no `updatedAt`, writes only
 * through `saveOrgBriefDefaults`'s real-change arm) but DELETABLE — the row
 * dies with its organization (FK CASCADE); deliberately NO `forbid_mutation`
 * trigger, so this table is NOT in the capture-partition universe. Erasure
 * posture `no_person_data`.
 */
export const organizationBriefDefaultVersions = pgTable(
  "organization_brief_default_versions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    version: integer("version").notNull(),
    /** The defaults document as saved at this version. */
    doc: jsonb("doc").$type<OrgBriefDefaultsDoc>().notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    unique("organization_brief_default_versions_organization_id_version_unique").on(
      table.organizationId,
      table.version,
    ),
  ],
);

/**
 * Per-job staff assignments: owners (plural) and interviewers. One row per
 * (person, role); the role is `text` + CHECK, with the Zod enum at the choke
 * points as the only validator (the `org_memberships` regime, never a PG enum).
 * Written ONLY through `saveJobPeople` (`job-staff.ts`,
 * CHOKE_WRITE_PROTECTION per ADR-0101). An assignment is a routing hint,
 * never a decision permission. ONE deliberate
 * exception (ADR-0149): assignment is the staff-side VISIBILITY axis —
 * `jobStaffVisibilitySql` derives from these rows for `assignee_only` jobs.
 * Mutable relation, deliberately NOT
 * capture (the `org_memberships` posture): the person FK CASCADE removes
 * assignments on erasure (`erased_cascade`), and the job FK CASCADE removes
 * them with the job. Assignments are not projected into chunks and never
 * influence candidate search.
 */
export const jobStaffAssignments = pgTable(
  "job_staff_assignments",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    jobId: uuid("job_id")
      .notNull()
      .references(() => jobs.id, { onDelete: "cascade" }),
    personId: uuid("person_id")
      .notNull()
      .references(() => persons.id, { onDelete: "cascade" }),
    role: text("role").$type<JobStaffRole>().notNull(),
    ...createdAtOnly,
  },
  (table) => [
    // Mirrors JOB_STAFF_ROLES (@matchwire/schema) — additive growth relaxes
    // this CHECK in a migration (the candidate_evaluations_grade_check type).
    check("job_staff_assignments_role_check", sql`${table.role} IN ('owner', 'interviewer')`),
    // One row per person per role; cross-role overlap stays allowed (the
    // canonical mock's owner-and-interviewer).
    unique("job_staff_assignments_organization_job_id_person_id_role_unique").on(
      table.organizationId,
      table.jobId,
      table.personId,
      table.role,
    ),
  ],
);

/**
 * Full resume snapshots, one row per version. PII-bearing, so it lives under
 * the person: append-only by write discipline (no `updatedAt`) but DELETABLE —
 * erasure follows the person (ON DELETE CASCADE), unlike the capture layer.
 */
export const profileVersions = pgTable(
  "profile_versions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    personId: uuid("person_id")
      .notNull()
      .references(() => persons.id, { onDelete: "cascade" }),
    version: integer("version").notNull(),
    resume: jsonb("resume").$type<CandidateProfile>().notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    unique("profile_versions_person_id_version_unique").on(table.personId, table.version),
  ],
);

/**
 * Per-section embeddings for retrieval. Polymorphic owner: `ownerId`
 * points at a person or a job per `ownerType` (no FK — two possible targets).
 */
export const chunks = pgTable(
  "chunks",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    ownerType: text("owner_type").$type<"person" | "job">().notNull(),
    ownerId: uuid("owner_id").notNull(),
    source: text("source").$type<"resume" | "job">().notNull(),
    section: text("section").notNull(),
    text: text("text").notNull(),
    embedding: vector("embedding", { dimensions: EMBEDDING_DIMENSIONS }).notNull(),
    /**
     * The embedder that produced `embedding` (the rag `EMBEDDING_MODEL`), recorded by the one writer — no DEFAULT,
     * so a writer cannot leave the record implicit. A row whose record differs from the running embedder
     * is "stale": counted by `countStaleEmbeddings`, rebuilt by `rag:reembed_all`, and outside every distance read.
     */
    embeddingModel: text("embedding_model").notNull(),
    /** The vector width `embedding` was produced at — `EMBEDDING_DIMENSIONS` today; the record for the day it changes. */
    embeddingDims: integer("embedding_dims").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    // Dense retrieval walks ONE source at a time, so the HNSW index is split
    // per source (partial, predicate on the literal the query embeds): a
    // mixed index would post-filter `source` after the graph walk and, at
    // `hnsw.max_scan_tuples`, silently drop rows. ADR-0191.
    index("chunks_embedding_resume_idx")
      .using("hnsw", table.embedding.op("vector_cosine_ops"))
      .where(sql`${table.source} = 'resume'`),
    index("chunks_embedding_job_idx")
      .using("hnsw", table.embedding.op("vector_cosine_ops"))
      .where(sql`${table.source} = 'job'`),
    index("chunks_owner_idx").on(table.ownerType, table.ownerId),
  ],
);

// ---------------------------------------------------------------------------
// Capture layer (ADR-0064) — the irreversible format.
//
// Shared discipline for the five tables below:
// - APPEND-ONLY: a shared `forbid_mutation()` trigger (created in the
//   migration, not representable here) raises on UPDATE and DELETE.
// - PII-FREE: humans appear only as opaque `subject_token`-style uuids; no
//   name/email columns; free text only where explicitly allowed
//   (`interests.rationale`).
// - No FK to `persons` — erasure must not cascade into (or be blocked by)
//   the event log. Person-owned capture tables carry no organization FK at
//   all; org-owned capture tables keep theirs ON DELETE no action, so an
//   organization cannot be silently deleted out from under its append-only
//   history. That is one half of the ON DELETE convention for every FK to
//   `organizations`: capture is NO ACTION (an organization cannot be deleted
//   out from under its history); an organization-owned mutable row CASCADEs;
//   the conversation tables (`threads`, `thread_topics`, `thread_participants`,
//   `messages`) hold people's own words, so their erasure is the sweep's job
//   and they stay NO ACTION; `candidacy_decision_records` is choke-guarded
//   append-only and stays CASCADE (the same posture as a person's erasure).
//   No organization deletion path exists today. The known departures —
//   `trusted_issuers` on NO
//   ACTION, `thread_workstates` on CASCADE (and the EE journal's
//   `api_credentials`, the same NO ACTION) — are aligned when that deletion
//   path is designed, not before.
// - Enum-like columns are `text`: the columns are the format lock; value sets
//   extend additively without a migration and are validated at the boundary
//   by the canonical Zod contracts. This is the whole schema's vocabulary
//   convention, not the capture layer's alone, and it draws one line: a
//   vocabulary column carries a CHECK only when it has writers on more than
//   one side of a boundary — a column with a single choke point is bound by
//   Zod alone. The CHECKs that exist stay (a migration that drops them buys
//   nothing), and sibling vocabulary columns never split inside one table: a
//   table that CHECKs one vocabulary column CHECKs all of them
//   (`interview_slots.status` set the precedent; `consent_records` and the
//   two import-source trays follow it).
// ---------------------------------------------------------------------------

/** Columns every capture-layer table shares. */
const captureColumns = {
  id: uuid("id").primaryKey().defaultRandom(),
  /**
   * How the event entered the system (`observed` / `provided` / `inferred`).
   * Typed with `@matchwire/schema`'s capture enum so the column and the Zod
   * gate cannot drift. A contract column of the capture layer (ADR-0064): the
   * record of origin is kept even where no reader exists today — it is never
   * dropped as a zero-reader column.
   */
  provenance: text("provenance").$type<Provenance>().notNull(),
  /** When the event happened (vs `createdAt` = when it was recorded). */
  occurredAt: timestamp("occurred_at", { withTimezone: true }).notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
};

/**
 * Capture columns for ORG-OWNED capture tables (exposure/decision events an
 * organization produced): the shared capture columns plus the owning
 * organization's FK, kept ON DELETE no action so an organization cannot be
 * silently deleted out from under its append-only history.
 */
const orgCaptureColumns = {
  ...captureColumns,
  organizationId: uuid("organization_id")
    .notNull()
    .references(() => organizations.id),
};

/**
 * Who was shown what, by which ranker. Exposure must be recorded when it
 * happens because it cannot be reconstructed later.
 */
export const impressions = pgTable(
  "impressions",
  {
    ...orgCaptureColumns,
    // Monthly RANGE(occurred_at) partitioned parent (ADR-0114): the
    // partition key must be part of the PK, so `id` alone is no longer the
    // DB-enforced unique (uuid keeps it unique in practice; inbound FKs on
    // `id` are zero, verified before conversion). The partitioning itself is
    // physical DDL drizzle cannot express — it lives in the migration.
    id: uuid("id").defaultRandom().notNull(),
    viewerToken: uuid("viewer_token").notNull(),
    itemKind: text("item_kind").$type<"person" | "job">().notNull(),
    /** The shown job's id, or the shown person's `subject_token`. */
    itemRef: uuid("item_ref").notNull(),
    surface: text("surface").notNull(),
    rank: integer("rank").notNull(),
    /** Hash of the full result set the item appeared in. */
    setHash: text("set_hash").notNull(),
    rankerVersion: text("ranker_version").notNull(),
    score: real("score"),
    /** Ranking context — PII-free by convention (Zod boundary + review), not by DB constraint. */
    context: jsonb("context"),
  },
  (table) => [
    primaryKey({ columns: [table.id, table.occurredAt] }),
    // Pair formation (`hasInterestPairFormation`, `listFormedInterestPairJobsByPersonId`
    // in `interests.ts`: equality on organization + item_kind + item_ref), the
    // per-surface GROUP BY of `analytics.ts` (organization only) and the
    // exposure-pair read (`listRecentMatchExposurePairs` in `impressions.ts`:
    // organization + item_kind, max on occurred_at) — the last two skip
    // `item_ref` and use the weakest prefix.
    index("impressions_organization_id_item_kind_item_ref_occurred_at_idx").on(
      table.organizationId,
      table.itemKind,
      table.itemRef,
      table.occurredAt,
    ),
  ],
);

/**
 * Bidirectional intent, negatives first-class. `kind` values: interested | saved | not_interested | dismissed |
 * withdrawn (seeker-initiated withdrawal) | declined (hirer-initiated decline).
 */
export const interests = pgTable(
  "interests",
  {
    ...orgCaptureColumns,
    actorToken: uuid("actor_token").notNull(),
    direction: text("direction").$type<"person_to_job" | "job_to_person">().notNull(),
    personToken: uuid("person_token").notNull(),
    jobId: uuid("job_id").notNull(),
    kind: text("kind").notNull(),
    /**
     * The one free text the counterpart NEVER reads (ADR-0064): a reason on
     * the negative verbs `withdrawn` / `declined` only.
     */
    rationale: text("rationale"),
    /**
     * The one free text the counterpart DOES read (product canon §6): the
     * candidate's note to the company, allowed on `person_to_job` ×
     * `interested` only — read by the company before mutual interest and
     * placed first in the chat when it opens.
     */
    note: text("note"),
  },
  (table) => [
    // Pair fold (`hasInterestPairFormation`, `listFormedInterestPairJobsByPersonId`
    // in `interests.ts`); byPerson uses the (organization_id, person_token) prefix.
    index("interests_organization_id_person_token_job_id_idx").on(
      table.organizationId,
      table.personToken,
      table.jobId,
    ),
    // Supports byJob listing.
    index("interests_organization_id_job_id_idx").on(table.organizationId, table.jobId),
  ],
);

/**
 * Availability is distinct from interest. `kind` e.g.
 * actively_looking | open_to_move | open_to_side_job | not_looking.
 */
export const availabilitySignals = pgTable("availability_signals", {
  ...captureColumns,
  personToken: uuid("person_token").notNull(),
  kind: text("kind").notNull(),
  /**
   * When the signal takes effect — the history axis. The CURRENT value lives
   * in `resume.availability.earliestStartDate`; `saveIntent` (`interests.ts`)
   * copies it here so the stream keeps every past date.
   */
  effectiveFrom: timestamp("effective_from", { withTimezone: true }),
});

/**
 * The reciprocal learning label: one row per outcome of an organization ×
 * job × pseudonymous person, `kind` e.g. mutual_interest | agreed | hired |
 * withdrawn | declined, with the additive `detail` bag. Three writers —
 * `interests.ts` (`mutual_interest`, once both sides have shown interest on a
 * job), `agreements.ts` (`mutual_interest` on the agreement seat, when the
 * person answers interested to terms independent of any posting) and the
 * candidacy state machine in `candidacies.ts` (via
 * `CANDIDACY_CAPTURE_MAP`) — and six readers: `interests.ts` itself (the
 * existing-row check before it writes), analytics, the employer report, the
 * material-disclosure gate, the RAG learned-train fold and, in EE, the
 * credit ledger, all of which project only the label columns.
 *
 * The two utility columns were dropped together with the eval contract that
 * named them: matchwire's LLM exchanges or adjusts no terms on behalf of the
 * parties (ADR-0046), so there is no outcome to simulate or score (ADR-0064
 * Consequences).
 */
export const matchOutcomes = pgTable(
  "match_outcomes",
  {
    ...orgCaptureColumns,
    personToken: uuid("person_token").notNull(),
    /** The seat's job (opaque ref); null when the outcome happened on the agreed terms (ADR-0229). */
    jobId: uuid("job_id"),
    /** The seat's agreed terms (opaque ref, the `interview_confirmations` posture); null on a job seat. */
    agreementId: uuid("agreement_id"),
    kind: text("kind").notNull(),
    detail: jsonb("detail"),
  },
  (table) => [
    // The seat names exactly one thing — the `requisitions_seat_check` posture on capture.
    check("match_outcomes_seat_check", sql`num_nonnulls(${table.jobId}, ${table.agreementId}) = 1`),
    index("match_outcomes_organization_id_idx").on(table.organizationId),
  ],
);

/**
 * Verification is orthogonal to provenance: 0..n annotations per claim.
 * State transitions append rows rather than mutating prior annotations.
 * `claimPath` points into the profile; the canonical schema owns its grammar.
 */
export const verificationAnnotations = pgTable("verification_annotations", {
  ...captureColumns,
  personToken: uuid("person_token").notNull(),
  claimPath: text("claim_path").notNull(),
  state: text("state").$type<VerificationState>().notNull(),
  method: text("method").$type<VerificationMethod>().notNull(),
  verifiedAt: timestamp("verified_at", { withTimezone: true }).notNull(),
  verifiedByToken: uuid("verified_by_token").notNull(),
  issuerTrustLevel: text("issuer_trust_level").$type<IssuerTrustLevel>().notNull(),
  /** Opaque VC or status-list reference; nothing dereferences it here. */
  evidenceRef: jsonb("evidence_ref"),
});

/**
 * The organization-scoped issuer trust registry records which external VC
 * issuers this organization trusts, and at which level. MUTABLE organization
 * preference (the `subscriptions` posture, NOT capture), no person data.
 * Deny-by-default: `verifyExternalCredential` promotes a credential ONLY when
 * its issuer is listed here, and never fetches from an unregistered origin.
 * Curated by the organization's `admin` (the role gate inside the two choke
 * functions) on a future organization settings surface — web and its MCP
 * mirror, the same scope for staff and their connected AI — which ships in
 * the same change as the presentation tool for the person's AI, once the
 * product canon names a scene for external credentials. Today neither
 * surface exists: nothing in production registers an issuer or presents a
 * credential, so no row can arrive and the feature is structurally off by
 * design (ADR-0096). Written ONLY through
 * `packages/db/src/trusted-issuers.ts` (upsert/remove, choke-write
 * registered); any future surface, operator script included, goes through
 * those two functions.
 */
export const trustedIssuers = pgTable(
  "trusted_issuers",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id),
    /** The issuer identifier exactly as it appears in the credential (did:web:… or https://…). */
    issuerRef: text("issuer_ref").notNull(),
    displayName: text("display_name").notNull(),
    trustLevel: text("trust_level").$type<RegistryTrustLevel>().notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    unique("trusted_issuers_organization_id_issuer_ref_unique").on(
      table.organizationId,
      table.issuerRef,
    ),
  ],
);

// ---------------------------------------------------------------------------
// Disclosure/consent gate (ADR-0067) — the staged-disclosure boundary made
// recordable. `consent_records` and `disclosure_events` share the capture
// discipline (append-only trigger, PII-free, tokens not FKs, organization FK ON
// DELETE no action); the enum-like text columns are typed with
// `@matchwire/schema`'s disclosure gates ("columns are the lock, Zod is the
// gate").
// ---------------------------------------------------------------------------

/**
 * Append-only consent event stream (never a mutable flag): a grant or a
 * withdrawal per `(person_token, grantee_organization_id)`; the current state is
 * the pure fold `resolveConsentState` (GDPR Art. 7 demonstrable consent).
 * `level` is required-iff-`granted` at the Zod boundary; the column stays
 * loose. No FK to `persons` (erasure unlinkability, ADR-0064 posture).
 */
export const consentRecords = pgTable(
  "consent_records",
  {
    ...captureColumns,
    personToken: uuid("person_token").notNull(),
    /** The organization being granted (or losing) visibility. */
    granteeOrganizationId: uuid("grantee_organization_id")
      .notNull()
      .references(() => organizations.id),
    kind: text("kind").$type<ConsentEventKind>().notNull(),
    level: text("level").$type<VisibilityLevel>(),
    /**
     * WHY a seam-written grant fired (`identityGrantTriggerSchema`,
     * revised ADR-0200): the pair-milestone event that executed the person's
     * identity disclosure policy. NULL on withdrawals and hand-written
     * grants; never an input to the fold — the record rail reads it so every
     * automatic grant carries its reason.
     */
    grantTrigger: text("grant_trigger").$type<IdentityGrantTrigger>(),
    /**
     * WHY a seam-written withdrawal fired (`sharingEndTriggerSchema`): the sharing-end clock
     * closed the pair. NULL on the person's
     * own explicit withdrawals and on every grant; never an input to the fold
     * — the record rail words clock closures differently, and the epoch rule
     * re-arms only past clock-written rows.
     */
    endTrigger: text("end_trigger").$type<SharingEndTrigger>(),
  },
  (table) => [
    // The disclosure gate / consent list / intent fold all bind person_token
    // ONLY (cross-org fold, ADR-0067).
    index("consent_records_person_token_idx").on(table.personToken),
    // Mirrors `sharingEndTriggerSchema` (NULL passes), and only a withdrawal
    // may carry one — the clock never writes grants.
    check(
      "consent_records_end_trigger_check",
      sql`${table.endTrigger} IS NULL OR (${table.kind} = 'withdrawn' AND ${table.endTrigger} IN ('engagement_ended'))`,
    ),
    // The table's sibling vocabulary columns CHECK together (the capture
    // banner's line): `consentEventKindSchema`, `visibilityLevelSchema` (NULL
    // passes — withdrawals carry none) and `identityGrantTriggerSchema` (NULL
    // passes — withdrawals and hand-written grants). Vocabulary only; the
    // writers in `consent.ts` keep the pairing rules.
    check("consent_records_kind_check", sql`${table.kind} IN ('granted', 'withdrawn')`),
    check(
      "consent_records_level_check",
      sql`${table.level} IS NULL OR ${table.level} IN ('none', 'anonymous', 'full')`,
    ),
    check(
      "consent_records_grant_trigger_check",
      sql`${table.grantTrigger} IS NULL OR ${table.grantTrigger} IN ('application', 'mutual_interest', 'scheduling', 'interview_passed')`,
    ),
  ],
);

/**
 * Append-only record of every disclosure of one of the person's materials to a specific organization across the
 * organization boundary (`material_id` + `material_action`: opened / viewed / downloaded — ADR-0159). This is
 * not an impression: impressions capture per-item ranking exposure for learning; this captures a boundary
 * crossing for the person's own accountability trail ("which company opened what, when"). Whole-profile
 * crossings are gated by `canDisclose` over `consent_records` and write no row here — the consent stream is
 * their record; same-organization reads are not logged. The grantee is the only party recorded: no accessor
 * identity, no level/basis columns (every row is a `full`-level consent-based disclosure by construction).
 */
export const disclosureEvents = pgTable(
  "disclosure_events",
  {
    ...captureColumns,
    personToken: uuid("person_token").notNull(),
    /** The organization the data was disclosed to. */
    granteeOrganizationId: uuid("grantee_organization_id")
      .notNull()
      .references(() => organizations.id),
    /**
     * The disclosed material (`profile_import_sources.id`) on a per-material
     * row (ADR-0159) — FK-less opaque ref: the record survives the material's
     * deletion (and its person's erasure) unlinkably.
     */
    materialId: uuid("material_id"),
    /** What happened to the material (`materialDisclosureActionSchema`); paired with `material_id`. */
    materialAction: text("material_action").$type<MaterialDisclosureAction>(),
  },
  (table) => [
    // Mirrors `materialDisclosureActionSchema` (NULL passes — whole-profile rows).
    check(
      "disclosure_events_material_action_check",
      sql`${table.materialAction} IS NULL OR ${table.materialAction} IN ('opened', 'viewed', 'downloaded')`,
    ),
    // A material row carries both axes or neither — existing rows and the
    // whole-profile writers stay untouched (both columns NULL).
    check(
      "disclosure_events_material_pair_check",
      sql`(${table.materialId} IS NULL) = (${table.materialAction} IS NULL)`,
    ),
    // The /privacy and material-disclosure reads bind person_token first (the
    // consent-family posture: the four sibling ledgers carry the same index).
    index("disclosure_events_person_token_idx").on(table.personToken),
  ],
);

/**
 * WHY a `company_granted` row of the material ledger was written: the
 * milestone seam's four fire points (`identityGrantTriggerSchema` verbatim)
 * plus `request` — the person's explicit answer to a share request (the
 * `contact_share_records.grant_trigger` vocabulary). The material
 * column's own vocabulary: the identity schema stays the seam's.
 */
export type MaterialGrantTrigger = IdentityGrantTrigger | "request";

/**
 * Append-only material consent event stream (ADR-0159) — the per-material
 * counterpart of `consent_records`, same capture discipline (append-only
 * trigger, PII-free, tokens not FKs, organization FK ON DELETE no action) and
 * the same fold grammar: the current state is the pure fold
 * `resolveMaterialConsentState`, latest event per axis wins. Deliberately its
 * OWN stream — the whole-profile `consent_records` grammar stays untouched
 * (ADR-0067 vocabulary is irreversible), and the two folds never mix.
 * Written ONLY by the `material-disclosure.ts` choke verbs (ADR-0101).
 */
export const materialConsentRecords = pgTable(
  "material_consent_records",
  {
    ...captureColumns,
    personToken: uuid("person_token").notNull(),
    /**
     * The material (`profile_import_sources.id`) — deliberately NO FK: the
     * consent history is capture and must survive the material's deletion
     * (and its person's erasure) as a pseudonymous record; a dangling id is
     * the designed post-deletion state, never an error.
     */
    materialId: uuid("material_id").notNull(),
    kind: text("kind").$type<MaterialConsentEventKind>().notNull(),
    /** The set policy (`materialDisclosurePolicySchema`); present iff kind is `policy_set`. */
    policy: text("policy").$type<MaterialDisclosurePolicy>(),
    /** The granted/withdrawn organization; present iff kind is `company_granted`/`company_withdrawn`. */
    granteeOrganizationId: uuid("grantee_organization_id").references(() => organizations.id),
    /**
     * WHY the milestone seam's material arm (or the request answer arm) wrote
     * a `company_granted` row ({@link MaterialGrantTrigger}). NULL on the
     * person's own shelf grants, withdrawals, policy sets, and
     * continuity-migration rows; never an input to the fold — recorded so
     * every automatic opening carries its reason for the consent-history
     * reads.
     */
    grantTrigger: text("grant_trigger").$type<MaterialGrantTrigger>(),
    /**
     * WHY a seam-written withdrawal fired (`sharingEndTriggerSchema`): the sharing-end clock
     * closed the pair's material shares. NULL
     * on the person's own explicit acts; never an input to the fold.
     */
    endTrigger: text("end_trigger").$type<SharingEndTrigger>(),
  },
  (table) => [
    // The fold reads the person's whole stream (cross-material, cross-org),
    // the consent_records posture.
    index("material_consent_records_person_token_idx").on(table.personToken),
    // Mirrors `materialConsentEventKindSchema`.
    check(
      "material_consent_records_kind_check",
      sql`${table.kind} IN ('policy_set', 'company_granted', 'company_withdrawn')`,
    ),
    // Mirrors `materialDisclosurePolicySchema` (NULL passes — company_* rows).
    check(
      "material_consent_records_policy_check",
      sql`${table.policy} IS NULL OR ${table.policy} IN ('private', 'on_match', 'on_scheduling', 'on_interview_passed')`,
    ),
    // A policy rides policy_set rows exactly; a grantee rides company_* rows
    // exactly — the invalid combinations are unrepresentable.
    check(
      "material_consent_records_policy_presence_check",
      sql`(${table.kind} = 'policy_set') = (${table.policy} IS NOT NULL)`,
    ),
    check(
      "material_consent_records_grantee_presence_check",
      sql`(${table.kind} <> 'policy_set') = (${table.granteeOrganizationId} IS NOT NULL)`,
    ),
    // Mirrors `MaterialGrantTrigger` (NULL passes — human-UI and migration
    // rows), and only a `company_granted` row may carry one.
    check(
      "material_consent_records_grant_trigger_check",
      sql`${table.grantTrigger} IS NULL OR (${table.kind} = 'company_granted' AND ${table.grantTrigger} IN ('application', 'mutual_interest', 'scheduling', 'interview_passed', 'request'))`,
    ),
    // Mirrors `sharingEndTriggerSchema` (NULL passes), and only a withdrawal
    // may carry one — the clock never writes grants or policy sets.
    check(
      "material_consent_records_end_trigger_check",
      sql`${table.endTrigger} IS NULL OR (${table.kind} = 'company_withdrawn' AND ${table.endTrigger} IN ('engagement_ended'))`,
    ),
  ],
);

/**
 * Keep policy events separate from recorded openings. A change in policy governs later
 * milestones and must not rewrite the history of access (ADR-0200).
 */
export const disclosurePolicyRecords = pgTable(
  "disclosure_policy_records",
  {
    ...captureColumns,
    personToken: uuid("person_token").notNull(),
    subject: text("subject").$type<DisclosureSubject>().notNull(),
    /** The set policy (`disclosurePolicySchema` — the material enum, shared verbatim). */
    policy: text("policy").$type<DisclosurePolicy>().notNull(),
  },
  (table) => [
    // The fold reads the person's whole stream (cross-subject).
    index("disclosure_policy_records_person_token_idx").on(table.personToken),
    // Mirrors `disclosureSubjectSchema`.
    check(
      "disclosure_policy_records_subject_check",
      sql`${table.subject} IN ('identity', 'email', 'phone')`,
    ),
    // Mirrors `disclosurePolicySchema`.
    check(
      "disclosure_policy_records_policy_check",
      sql`${table.policy} IN ('private', 'on_match', 'on_scheduling', 'on_interview_passed')`,
    ),
  ],
);

/**
 * Append-only contact-share ledger: one grant row per
 * `(person_token, grantee_organization_id, subject)` — the moment a contact
 * channel was shared with a company, and why. Grant-only by design (D-010 —
 * a delivered contact does not come back; there is no withdrawal verb), and
 * value-free (D-006 — the granted thing is "reach me by this channel"; a
 * rotated value flows as the same channel's current state, so readers always
 * resolve the CURRENT value on `persons`). NOT a `consent_records` rider:
 * that stream's rows speak the name = whole-profile vocabulary
 * (`granted`/`full`) and its idempotence guard is pair-scoped — a shareable
 * on a different axis gets its own ledger, the `material_consent_records`
 * precedent. Written ONLY by `contact-share.ts` — two grant arms, the
 * milestone seam arm `recordContactAutoOpens` and the person's own answer
 * `recordContactGrantByAnswer` (`grant_trigger = 'request'`), and no
 * withdrawal verb; policy loosening and later number registration write
 * nothing here (non-retroactivity is structural). Same capture discipline as
 * `consent_records` (append-only trigger, PII-free, person token not FK,
 * organization FK ON DELETE no action).
 */
export const contactShareRecords = pgTable(
  "contact_share_records",
  {
    ...captureColumns,
    personToken: uuid("person_token").notNull(),
    /** The organization the contact channel was shared with. */
    granteeOrganizationId: uuid("grantee_organization_id")
      .notNull()
      .references(() => organizations.id),
    subject: text("subject").$type<ContactSubject>().notNull(),
    /**
     * WHY the grant was written — the seam's reach vocabulary
     * (`consent_records.grant_trigger`) plus `request`, the person's explicit
     * answer to a per-item share request. NOT NULL: every row names its
     * reason (no withdrawal verb exists, so no row is ever reason-less).
     */
    grantTrigger: text("grant_trigger").$type<ContactGrantTrigger>().notNull(),
  },
  (table) => [
    // Grant-only + at most one row per (pair, subject): idempotence is
    // structural — a re-fired milestone inserts ON CONFLICT DO NOTHING.
    unique("contact_share_records_pair_subject_unique").on(
      table.personToken,
      table.granteeOrganizationId,
      table.subject,
    ),
    // Mirrors `contactSubjectSchema` — identity grants live in consent_records.
    check("contact_share_records_subject_check", sql`${table.subject} IN ('email', 'phone')`),
    // Mirrors `contactGrantTriggerSchema`.
    check(
      "contact_share_records_grant_trigger_check",
      sql`${table.grantTrigger} IN ('application', 'mutual_interest', 'scheduling', 'interview_passed', 'request')`,
    ),
  ],
);

/**
 * Append-only legal-acceptance stream: one row per document a
 * person explicitly accepted on the consent face of their first session
 * (creation itself asks for nothing, ADR-0201) — who (`person_token`,
 * FK-less, erasure-unlinkable), when (`occurred_at`, server-fixed), and
 * WHICH document (`document_kind` + the opaque `document_version` identifier
 * + the `document_url` shown at acceptance time, kept verbatim as evidence).
 * Deliberately its OWN stream beside `consent_records` (disclosure consent,
 * ADR-0067) — the two vocabularies never mix, which is why the name avoids
 * the word "consent". Written ONLY by the `legal-acceptance.ts` choke
 * (`recordLegalAcceptance`); no dedupe — a re-acceptance appends, and the
 * pure fold `latestAcceptedVersions` (`@matchwire/schema`) makes the newest
 * row win. "No row = not accepted" is the data guarantee the re-consent flow builds on.
 */
export const legalAcceptances = pgTable(
  "legal_acceptances",
  {
    ...captureColumns,
    personToken: uuid("person_token").notNull(),
    realm: text("realm").$type<LegalAcceptanceRealm>().notNull(),
    documentKind: text("document_kind").$type<LegalDocumentKind>().notNull(),
    /** Opaque version identifier (env value verbatim; equality only). */
    documentVersion: text("document_version").notNull(),
    /** The URL presented at acceptance time. */
    documentUrl: text("document_url").notNull(),
    entrance: text("entrance").$type<LegalAcceptanceEntrance>().notNull(),
  },
  (table) => [
    index("legal_acceptances_person_token_idx").on(table.personToken),
    // Mirrors `legalAcceptanceRealmSchema` / `legalDocumentKindSchema` /
    // `legalAcceptanceEntranceSchema`. Only the interstitial's two
    // ceremonies ('revision_consent' / 'revision_notice') are written today;
    // the creation-time values stay because existing rows carry them
    // (append-only: the CHECK is never narrowed against the past).
    check("legal_acceptances_realm_check", sql`${table.realm} IN ('candidate', 'staff')`),
    check(
      "legal_acceptances_document_kind_check",
      sql`${table.documentKind} IN ('terms', 'privacy')`,
    ),
    check(
      "legal_acceptances_entrance_check",
      sql`${table.entrance} IN ('email', 'social', 'magic_link', 'invite', 'org_signup', 'revision_consent', 'revision_notice')`,
    ),
  ],
);

// ---------------------------------------------------------------------------
// Notification/subscription seam (ADR-0068) — who sent what to whom and when is exposure that cannot be reconstructed
// later. `notification_deliveries` joins the append-only capture discipline (trigger in the migration);
// the preference side is deliberately MUTABLE — a person's choice, erasable with its owner. The core's
// preference rows are `notification_preferences` below; the market-benchmark opt-in is the EE journal's
// `market_benchmark_subscriptions` (the EE journal's own schema). See docs/decisions/0068.
// ---------------------------------------------------------------------------

/**
 * Append-only, PII-free delivery log — a kind of impression: one row per
 * recipient × channel send decision, written by the single choke point
 * `publishNotification` BEFORE the channel dispatches (row-first,
 * at-least-once). Deliberately has NO payload/body column — the absence is
 * the lock: refs and tokens only, content is rendered at read time through
 * the disclosure gate, so consent withdrawal retro-hides content and rows
 * survive `deletePerson` as unlinkable pseudonymous events. A sibling of
 * `impressions`, never a replacement.
 *
 * Org-attributed capture: `organization_id` is the organization the
 * notification BELONGS to (the employer side of the event — the same value
 * the disclosure gate reads as the viewer), never the recipient's own
 * membership, because a candidate recipient belongs to no organization. It
 * is what an employer-face read narrows by; the recipient axis stays
 * `recipient_token`. The dedupe ledger deliberately does NOT follow — its
 * lock is service-global (ADR-0068).
 */
export const notificationDeliveries = pgTable(
  "notification_deliveries",
  {
    ...orgCaptureColumns,
    // Monthly RANGE(occurred_at) partitioned parent (ADR-0114): the
    // partition key must be part of the PK,
    // so `id` alone is no longer the DB-enforced unique (uuid keeps it unique
    // in practice; the three channel attempt tables reference `id` as an
    // opaque column, no FK — see webhook/email/push_deliveries). The
    // partitioning itself is physical DDL drizzle cannot express — it lives
    // in the migration.
    id: uuid("id").defaultRandom().notNull(),
    /** The recipient's opaque `subject_token` (no FK — erasure posture). */
    recipientToken: uuid("recipient_token").notNull(),
    /**
     * The side the publisher addressed the notification to, as the event
     * stated it: the candidate whom the record is about, or staff of the
     * organization. A role and no person data. Never worked out from
     * `recipient_token`, a membership or the kind (ADR-0068). NULL on a row
     * published before the side was recorded.
     */
    addressedTo: text("addressed_to").$type<NotificationAddressee>(),
    kind: text("kind").$type<NotificationKind>().notNull(),
    channel: text("channel").$type<NotificationChannelName>().notNull(),
    subjectKind: text("subject_kind").$type<NotificationSubjectKind>().notNull(),
    /** What the notification is about, by ref only (mirrors `impressions.item_ref`). */
    subjectRef: text("subject_ref").notNull(),
    /** Idempotency key — at most one delivery per (recipient, kind, channel, key). */
    dedupeKey: text("dedupe_key"),
    /**
     * The job the event belongs to, resolved ONCE by `publishNotification`
     * (a `job` subject's ref, a `candidacy`'s requisition, a `thread`'s job
     * subject, or the fire point's `jobId` on a person subject) and NULL for
     * events that belong to no job (organization/endpoint/module-added subjects).
     * The webhook channel's job axis (ADR-0187): endpoints belong to jobs,
     * so an event with no job never fans out. No FK — capture row.
     */
    jobId: uuid("job_id"),
    /**
     * The seat an ORGANIZATION-subject or WEBHOOK_ENDPOINT-subject event is
     * about, as the fire point handed it over (`subject.seat`): a job, or a
     * record of agreed terms — at most one of the two, and both NULL on
     * every other row. What a staff read of this log judges the row by
     * (ADR-0149). Deliberately not `job_id`: that is the webhook channel's
     * axis, and such an event reaches no job webhook (ADR-0187). No FK —
     * capture row.
     */
    seatJobId: uuid("seat_job_id"),
    /** The same seat when it is a record of agreed terms rather than a job — see `seat_job_id`. */
    seatAgreementId: uuid("seat_agreement_id"),
  },
  (table) => [
    primaryKey({ columns: [table.id, table.occurredAt] }),
    // Column names written bare: a CHECK on a partitioned parent is copied to
    // every partition, where the parent's name qualifies nothing.
    check(
      "notification_deliveries_one_seat_check",
      sql`num_nonnulls("seat_job_id", "seat_agreement_id") <= 1`,
    ),
    check(
      "notification_deliveries_addressed_to_check",
      sql`"addressed_to" IN ('candidate', 'staff')`,
    ),
    // The dedupe lock moved to `notification_dedupe` because a partitioned
    // parent's UNIQUE must include the partition key, which would weaken
    // dedupe to month scope — ADR-0068 forbids that). This index is now a
    // plain (non-unique) partial index so the fast-path SELECT in
    // `publishNotification` keeps its index scan; the columns match the
    // ledger's PK on purpose.
    index("notification_deliveries_dedupe_lookup_idx")
      .on(table.recipientToken, table.kind, table.channel, table.dedupeKey)
      .where(sql`${table.dedupeKey} IS NOT NULL`),
    // In-app inbox / saved-search history: equality on 3 columns, then
    // ORDER BY occurred_at DESC via backward scan. Semantic name — the
    // column-concatenated name would exceed Postgres's 63-char identifier
    // limit and be silently truncated.
    index("notification_deliveries_inbox_read_idx").on(
      table.kind,
      table.channel,
      table.recipientToken,
      table.occurredAt,
    ),
    // Scout-quota month-window count and monthly-rollup shape.
    index("notification_deliveries_kind_occurred_at_idx").on(table.kind, table.occurredAt),
    // Backs the delivery page's keyset total order
    // (occurred_at DESC, id DESC) of `listNotificationDeliveriesPage`.
    index("notification_deliveries_occurred_at_id_idx").on(table.occurredAt, table.id),
    // Same keyset order under the employer face's organization predicate.
    index("notification_deliveries_organization_id_occurred_at_id_idx").on(
      table.organizationId,
      table.occurredAt,
      table.id,
    ),
  ],
);

/**
 * The notification dedupe lock ledger has one narrow row per
 * `(recipient, kind, channel, dedupe_key)` — the composite PK is the
 * global UNIQUE that `notification_deliveries` lost when it became a
 * partitioned parent (a parent UNIQUE must include the partition key, which
 * would weaken ADR-0068's "same key delivers once, regardless of time" to
 * month scope). `publishNotification` INSERTs here `onConflictDoNothing` in
 * the SAME transaction as the delivery row; a lost race rolls the whole
 * publish back (`DeduplicatedError`). NOT capture (no occurred_at/provenance
 * — a lock, not a domain event), but append-only via `forbid_mutation`: a
 * deleted lock row would re-deliver a duplicate.
 */
export const notificationDedupe = pgTable(
  "notification_dedupe",
  {
    /** The recipient's opaque `subject_token` (no FK — erasure posture). */
    recipientToken: uuid("recipient_token").notNull(),
    kind: text("kind").$type<NotificationKind>().notNull(),
    channel: text("channel").$type<NotificationChannelName>().notNull(),
    dedupeKey: text("dedupe_key").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    // Explicit short name — the drizzle-generated column-concatenated name
    // would exceed Postgres's 63-char identifier limit and be silently
    // truncated. Service-global: the same key delivers once, ADR-0068.
    primaryKey({
      name: "notification_dedupe_pk",
      columns: [table.recipientToken, table.kind, table.channel, table.dedupeKey],
    }),
  ],
);

/**
 * A person's kind×channel notification preference override uses one row
 * per explicit departure from `NOTIFICATION_PREFERENCE_DEFAULTS` — absence
 * of a row MEANS the default, so default changes take effect without a
 * migration while explicit user choices survive them. `kind` can also be the
 * key of a settings line that a loaded module added, and its default is on
 * for email and push. MUTABLE preference,
 * NOT capture (the `subscriptions` posture, ADR-0068): it dies with its
 * owner (`person_id` ON DELETE CASCADE). `kind`/`channel` are text columns
 * checked at the ONE write choke point `setNotificationPreference`
 * (`notification-preferences.ts`, ADR-0101).
 */
export const notificationPreferences = pgTable(
  "notification_preferences",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    personId: uuid("person_id")
      .notNull()
      .references(() => persons.id, { onDelete: "cascade" }),
    kind: text("kind").$type<NotificationPreferenceKind | (string & {})>().notNull(),
    channel: text("channel").$type<NotificationExternalChannel>().notNull(),
    enabled: boolean("enabled").notNull(),
    ...createdAtOnly,
  },
  (table) => [
    // One override per cell — the upsert anchor of setNotificationPreference.
    uniqueIndex("notification_preferences_cell_unique").on(
      table.personId,
      table.kind,
      table.channel,
    ),
  ],
);

/**
 * A person's own instruction for how matchwire drafts the note to a company
 * in one MOMENT (`match` = answering a match card, `outreach` = reaching out
 * to a job the person found; ADR-0235 §4, D-087). One row per explicit
 * departure from `DEFAULT_DRAFTING_INSTRUCTIONS` — absence of a row MEANS the
 * default, so a default rewrite reaches everyone who never rewrote it while a
 * person's own text survives it; a save that equals the default deletes the
 * row for the same reason. MUTABLE setting, NOT capture (the
 * `notification_preferences` posture): it dies with its owner (`person_id`
 * ON DELETE CASCADE). The person alone reads it — it is never disclosed to a
 * company and leaves no trace on a company's reads. `moment` and the 1–1000
 * character `instruction` are gated by Zod at the ONE write choke point
 * `setDraftingInstruction` (`drafting-instructions.ts`, ADR-0101) and by the
 * checks below.
 */
export const draftingInstructions = pgTable(
  "drafting_instructions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    personId: uuid("person_id")
      .notNull()
      .references(() => persons.id, { onDelete: "cascade" }),
    /** Which moment the instruction is for: `match` or `outreach`. */
    moment: text("moment").$type<DraftingMoment>().notNull(),
    /** The person's instruction, as they wrote it (trimmed; 1–1000 characters). */
    instruction: text("instruction").notNull(),
    ...createdAtOnly,
  },
  (table) => [
    // One override per moment — the upsert anchor of setDraftingInstruction.
    uniqueIndex("drafting_instructions_person_moment_unique").on(table.personId, table.moment),
    check("drafting_instructions_moment_check", sql`${table.moment} IN ('match', 'outreach')`),
    check(
      "drafting_instructions_instruction_check",
      sql`char_length(${table.instruction}) BETWEEN 1 AND 1000`,
    ),
  ],
);

/**
 * One notification-email delivery attempt log (ADR-0106 discipline):
 * MUTABLE operational state, deliberately NOT capture — the exposure fact is
 * the `notification_deliveries` row it references. Deliberately stores NO
 * address and NO body (render-at-send, ADR-0068): the worker re-resolves the
 * recipient's verified sign-in address at dispatch time. The UNIQUE
 * `notification_delivery_id` is the idempotency anchor: re-publishes and the
 * digest cron's re-scans collapse onto one attempt row per event. No feature
 * reads `message_id` and `smtp_response`: an operator does, when an accepted
 * mail did not arrive, and an erasure sets both to NULL (ADR-0092).
 */
export const emailDeliveries = pgTable(
  "email_deliveries",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    /**
     * The capture row this attempt delivers. NO FK — partitioned parent
     * (ADR-0114); integrity comes from the channel choke points, and the
     * capture row is append-only (never deleted), so orphans cannot arise.
     */
    notificationDeliveryId: uuid("notification_delivery_id").notNull(),
    attempts: integer("attempts").notNull().default(0),
    /** Truncated transport error text — addresses and bodies are never stored. */
    lastError: text("last_error"),
    /** Set on the successful send; NULL while pending or after a permanent failure. */
    deliveredAt: timestamp("delivered_at", { withTimezone: true }),
    /**
     * The Message-ID header of the accepted mail — the sender's own id (a
     * random part at the sender's domain, never the recipient), the key that
     * names the same mail in the receiving server's log and in the received
     * mail's headers. NULL until a send is accepted, and when the transport
     * reported none.
     */
    messageId: text("message_id"),
    /**
     * The last reply of the SMTP peer that accepted the mail, on one line and
     * truncated, with every address shape masked — the provider's own receipt
     * (its reference, when the reply carries one). NULL until a send is
     * accepted, and when the transport reported none.
     */
    smtpResponse: text("smtp_response"),
    ...timestamps,
  },
  (table) => [
    // ONE attempt row per notification event — the dedupe/idempotency anchor
    // (re-publish and digest re-scan both land on the conflict).
    uniqueIndex("email_deliveries_notification_delivery_unique").on(table.notificationDeliveryId),
  ],
);

/**
 * Provider-reported delivery suppression ledger (ADR-0124): one row per
 * (address-hash, reason), service-global like `email_deliveries`. Stores
 * ONLY the SHA-256 hex of the normalized (lowercased+trimmed) address —
 * never the raw email — so the row survives person erasure
 * (`pseudonymous_survivor`) and keeps protecting sender reputation after
 * the person is gone. `last_event_at` tracks the newest provider event;
 * Svix-style at-least-once redelivery collapses onto the UNIQUE anchor.
 * Written ONLY through `email-suppression.ts` (`CHOKE_WRITE_PROTECTION`).
 */
export const emailSuppressions = pgTable(
  "email_suppressions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    /** SHA-256 hex of the normalized address — raw emails are never stored. */
    emailHash: text("email_hash").notNull(),
    reason: text("reason").$type<EmailSuppressionReason>().notNull(),
    /** Which provider reported the event (`'resend'` today). */
    source: text("source").notNull(),
    /** When the newest bounce/complaint event for this pair occurred. */
    lastEventAt: timestamp("last_event_at", { withTimezone: true }).notNull(),
    ...createdAtOnly,
  },
  (table) => [
    // One row per address×reason — the redelivery/upsert anchor.
    uniqueIndex("email_suppressions_email_hash_reason_unique").on(table.emailHash, table.reason),
  ],
);

/**
 * One browser's Web Push subscription is mutable, erasable
 * device registration (the `subscriptions` posture, ADR-0068) — it dies
 * with its person (CASCADE). `endpoint` is globally UNIQUE (one browser =
 * one endpoint; re-registering upserts, never duplicates). `p256dh`/`auth`
 * are the browser-minted encryption keys the Web Push protocol requires —
 * they grant delivery-to-this-browser only, no inbound authority.
 * `disabled_at` is the dead-subscription mark: set immediately on a
 * protocol-definitive 410/404 (no counter — Web Push expiry is definitive,
 * unlike ambiguous HTTP endpoints, ADR-0106) and cleared by
 * re-registration. Written ONLY through `push-subscriptions.ts` +
 * the delivery outcome module (`CHOKE_WRITE_PROTECTION`).
 */
export const pushSubscriptions = pgTable(
  "push_subscriptions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    personId: uuid("person_id")
      .notNull()
      .references(() => persons.id, { onDelete: "cascade" }),
    /** The push service URL for this browser — the natural identity (UNIQUE). */
    endpoint: text("endpoint").notNull().unique(),
    p256dh: text("p256dh").notNull(),
    auth: text("auth").notNull(),
    /** Optional display hint for the panel's subscription list. */
    userAgent: text("user_agent"),
    /**
     * Advanced by `recordPushAttemptOutcome` on every successful delivery and
     * read by both realms' notification-tab browser rows as "last delivered";
     * NULL = never delivered.
     */
    lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
    /** Dead-subscription mark (410/404 at send time); NULL = active. */
    disabledAt: timestamp("disabled_at", { withTimezone: true }),
    ...timestamps,
  },
  (table) => [index("push_subscriptions_person_id_idx").on(table.personId)],
);

/**
 * One Web Push delivery attempt log is mutable operational
 * state, NOT capture (the `email_deliveries` posture).
 * One row per subscription × notification event — the UNIQUE pair is the
 * idempotency anchor. Dies with its subscription (CASCADE): a removed
 * browser takes its attempt residue with it.
 */
export const pushDeliveries = pgTable(
  "push_deliveries",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    pushSubscriptionId: uuid("push_subscription_id")
      .notNull()
      .references(() => pushSubscriptions.id, { onDelete: "cascade" }),
    /**
     * The capture row this attempt delivers. NO FK — partitioned parent
     * (ADR-0114); integrity comes from the channel choke points, and the
     * capture row is append-only (never deleted), so orphans cannot arise.
     */
    notificationDeliveryId: uuid("notification_delivery_id").notNull(),
    attempts: integer("attempts").notNull().default(0),
    /** Truncated transport error text — payloads are never stored. */
    lastError: text("last_error"),
    /** Set on the successful send; NULL while pending or after a permanent failure. */
    deliveredAt: timestamp("delivered_at", { withTimezone: true }),
    ...timestamps,
  },
  (table) => [
    uniqueIndex("push_deliveries_subscription_delivery_unique").on(
      table.pushSubscriptionId,
      table.notificationDeliveryId,
    ),
  ],
);

/**
 * One notification-SMS delivery attempt log (ADR-0106 discipline, the
 * `email_deliveries` posture verbatim): MUTABLE operational state,
 * deliberately NOT capture — the exposure fact is the
 * `notification_deliveries` row it references. Deliberately stores NO phone
 * number and NO body (render-at-send; this layer never holds a number,
 * ADR-0213): the worker re-resolves the recipient's verified contact-use
 * number at dispatch time. The UNIQUE `notification_delivery_id` is the
 * idempotency anchor: re-publishes collapse onto one attempt row per event.
 * No feature reads `provider_status`, `provider_error_code` and
 * `provider_status_at`: an operator does, when an accepted SMS did not arrive
 * (ADR-0092).
 */
export const smsDeliveries = pgTable(
  "sms_deliveries",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    /**
     * The capture row this attempt delivers. NO FK — partitioned parent
     * (ADR-0114); integrity comes from the channel choke points, and the
     * capture row is append-only (never deleted), so orphans cannot arise.
     */
    notificationDeliveryId: uuid("notification_delivery_id").notNull(),
    attempts: integer("attempts").notNull().default(0),
    /** Truncated transport/refusal text — numbers and bodies are never stored. */
    lastError: text("last_error"),
    /** Set on the successful send; NULL while pending or after a permanent failure. */
    deliveredAt: timestamp("delivered_at", { withTimezone: true }),
    /**
     * The provider's message id (Twilio `SM…`) the accepted send came back
     * with — the correlation key the delivery-status callback writes by. NULL for the log
     * driver and for every attempt the tap
     * refused or failed.
     */
    providerMessageId: text("provider_message_id"),
    /**
     * The highest-ranked status the provider has reported for the message:
     * queued < sending < sent < {delivered, undelivered, failed}. Written
     * only upward (the callback order is not guaranteed), so the row never
     * moves backwards and the first terminal state stays. NULL until the
     * first callback lands.
     */
    providerStatus: text("provider_status"),
    /** The provider's error code beside a `failed`/`undelivered` status (e.g. 30007); NULL otherwise. */
    providerErrorCode: integer("provider_error_code"),
    /** When the recorded `provider_status` was received. */
    providerStatusAt: timestamp("provider_status_at", { withTimezone: true }),
    ...timestamps,
  },
  (table) => [
    // ONE attempt row per notification event — the dedupe/idempotency anchor
    // (a re-publish lands on the conflict).
    uniqueIndex("sms_deliveries_notification_delivery_unique").on(table.notificationDeliveryId),
    // The callback's lookup key: one row per provider message; rows without
    // an accepted send (NULL) stay out of the index.
    uniqueIndex("sms_deliveries_provider_message_id_unique")
      .on(table.providerMessageId)
      .where(sql`${table.providerMessageId} IS NOT NULL`),
  ],
);

/**
 * One code-carrying SMS send — a phone-verification code or a two-factor
 * code — keyed by the provider's message id so the delivery-status callback
 * can leave the carrier's verdict beside the person and the purpose. These sends have no
 * `sms_deliveries` row (no notification
 * event stands behind them), and the rows that requested them are
 * short-lived — the verification request is deleted on cancel, restart or
 * purge, and better-auth rewrites its OTP row per send — so the receipt
 * lives here and outlives the code it belonged to. MUTABLE operational
 * state, never capture. Person-owned: rows die with their person
 * (`ON DELETE CASCADE`); there is no time-based purge. Deliberately stores
 * NO phone number, NO body and NO code (ADR-0213): (person, purpose, sid,
 * verdict) is the whole row. Inserted only by `sms-code-sends.ts`, with the
 * provider's message id; `provider_status`, `provider_error_code` and
 * `provider_status_at` are written only by `sms-delivery.ts`'s
 * `recordSmsProviderStatus`. The four provider columns carry the same names,
 * types and meaning as on `sms_deliveries`, so the receiver's ONE write treats
 * both ledgers alike. No feature reads `purpose` and the three status columns:
 * an operator does, when an accepted code did not arrive, and `purpose` says
 * which code the row is about (ADR-0092).
 */
export const smsCodeSends = pgTable(
  "sms_code_sends",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    /** The person the code was sent to. */
    personId: uuid("person_id")
      .notNull()
      .references(() => persons.id, { onDelete: "cascade" }),
    /** Which code the send carried: `verification` (the settings phone lane) or `two_factor` (the sign-in challenge and enrolment). */
    purpose: text("purpose").notNull(),
    /** The provider's message id (Twilio `SM…`) the accepted send came back with — the callback's correlation key. */
    providerMessageId: text("provider_message_id").notNull(),
    /**
     * The highest-ranked status the provider has reported for the message:
     * queued < sending < sent < {delivered, undelivered, failed}. Written
     * only upward (the callback order is not guaranteed), so the row never
     * moves backwards and the first terminal state stays. NULL until the
     * first callback lands.
     */
    providerStatus: text("provider_status"),
    /** The provider's error code beside a `failed`/`undelivered` status (e.g. 30007); NULL otherwise. */
    providerErrorCode: integer("provider_error_code"),
    /** When the recorded `provider_status` was received. */
    providerStatusAt: timestamp("provider_status_at", { withTimezone: true }),
    ...timestamps,
  },
  (table) => [
    // The callback's lookup key: one row per provider message.
    uniqueIndex("sms_code_sends_provider_message_id_unique").on(table.providerMessageId),
    // Delete-path leading index (a persons FK column of a table that grows per send).
    index("sms_code_sends_person_id_idx").on(table.personId),
    check("sms_code_sends_purpose_check", sql`${table.purpose} IN ('verification', 'two_factor')`),
  ],
);

/**
 * A PERSON's outbound-webhook endpoint: mutable egress configuration (the
 * `subscriptions` posture, NOT capture) owned by the candidate themselves —
 * where to POST signed thin events about their OWN notifications. The
 * person-axis mirror of `webhook_endpoints` (ADR-0106 discipline): the
 * signing `secret` is server-generated (`mw_whsec_*`), stored RETRIEVABLE
 * (HMAC signing needs the plaintext on every send; the secret grants NO
 * inbound authority) and surfaced show-once by the create/rotate choke
 * points only. The owner is the `person_id` FK itself (CASCADE — the
 * endpoint dies with its person, the `push_subscriptions` shape; no
 * pseudonymous creator column, unlike the job-axis table whose creator may
 * be erased independently of the org-owned row). Identified by its URL
 * within the person: the same URL on ANOTHER person is a different
 * subscription and stays allowed. Written ONLY by
 * `person-webhook-endpoints.ts` (CRUD) and `person-webhook-delivery.ts` (the
 * breaker's `consecutive_failures` / `auto_disabled_at`) — the registry's two
 * owners (`CHOKE_WRITE_PROTECTION`).
 */
export const personWebhookEndpoints = pgTable(
  "person_webhook_endpoints",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    /** The owning person — the whole authorization scope of every verb. */
    personId: uuid("person_id")
      .notNull()
      .references(() => persons.id, { onDelete: "cascade" }),
    /** Delivery target — every write re-guards it (https-only, public address); unique per person. */
    url: text("url").notNull(),
    /** Retrievable signing secret (`mw_whsec_*`) — show-once at the boundary. */
    secret: text("secret").notNull(),
    /** Subscribed kinds (Zod-gated candidate-receivable subset); NULL = all candidate-receivable kinds. */
    kinds: text("kinds").array().$type<NotificationKind[]>(),
    active: boolean("active").notNull().default(true),
    /** Set by the auto-disable breaker and cleared by reactivation. */
    autoDisabledAt: timestamp("auto_disabled_at", { withTimezone: true }),
    /** Consecutive permanent failures since the last success (breaker input). */
    consecutiveFailures: integer("consecutive_failures").notNull().default(0),
    /**
     * The OAuth `client_id` of the connection that registered the endpoint; NULL when none was
     * recorded. A plain value with no foreign key: the person's revocation of that connection
     * deletes the endpoint, and a client registration that is deleted later does not.
     */
    registeredClientId: text("registered_client_id"),
    ...timestamps,
  },
  (table) => [
    // The person-scope scan rides this index's leading column — no
    // separate person_id index needed.
    uniqueIndex("person_webhook_endpoints_person_id_url_unique").on(table.personId, table.url),
  ],
);

/**
 * One PERSON-axis webhook delivery attempt log (ADR-0106 discipline): the
 * `webhook_deliveries` mirror without the organization axis — a person's
 * endpoints have no organization scope, and the worker loads context by the
 * row's own unguessable id + joins. MUTABLE operational state, deliberately
 * NOT capture — the exposure fact is the `notification_deliveries` row it
 * references; this row tracks the at-least-once HTTP attempt lifecycle
 * (status/attempts/last error). The UNIQUE
 * `(endpoint_id, notification_delivery_id)` pair is the idempotency anchor:
 * re-publishes and re-enqueues collapse onto one row per endpoint × event.
 * Written ONLY through the fan-out channel and the worker-side outcome
 * module (`CHOKE_WRITE_PROTECTION`).
 */
export const personWebhookDeliveries = pgTable(
  "person_webhook_deliveries",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    /** The target endpoint; attempt rows die with it (CASCADE). */
    endpointId: uuid("endpoint_id")
      .notNull()
      .references(() => personWebhookEndpoints.id, { onDelete: "cascade" }),
    /**
     * The capture row this attempt delivers. NO FK — partitioned parent
     * (ADR-0114); integrity comes from the channel choke points, and the
     * capture row is append-only (never deleted), so orphans cannot arise.
     */
    notificationDeliveryId: uuid("notification_delivery_id").notNull(),
    status: text("status").$type<WebhookDeliveryStatus>().notNull().default("pending"),
    attempts: integer("attempts").notNull().default(0),
    lastAttemptAt: timestamp("last_attempt_at", { withTimezone: true }),
    lastStatusCode: integer("last_status_code"),
    /** Truncated transport error text — response BODIES are never stored. */
    lastError: text("last_error"),
    ...timestamps,
  },
  (table) => [
    uniqueIndex("person_webhook_deliveries_endpoint_delivery_unique").on(
      table.endpointId,
      table.notificationDeliveryId,
    ),
    // Attempt-log keyset for the per-endpoint read face: (created_at DESC,
    // id DESC) — the organization-axis observability index's mirror.
    index("person_webhook_deliveries_endpoint_created_at_id_idx").on(
      table.endpointId,
      table.createdAt,
      table.id,
    ),
  ],
);

// ---------------------------------------------------------------------------
// Messaging/thread seam (ADR-0069) — the conversation spine shared by the
// candidate and employer inboxes. All four tables are
// the MUTABLE, ERASABLE content class — deliberately NOT capture (no
// `forbid_mutation()` trigger): message bodies are user-authored PII and must
// die with their author, while the durable facts of the conversation already
// live in the capture layer (`notification_deliveries`, `interests`,
// `impressions`). See docs/decisions/0069.
// ---------------------------------------------------------------------------

/**
 * The ONE chat between a candidate and a company. A job is a topic inside
 * it: every mutual interest between the pair changes the topic, and the
 * earlier topics stay readable as history in `thread_topics`. `subject_kind`
 * / `subject_ref` are the COPY of the current topic — the `thread_topics` row
 * with the greatest `(opened_at, id)` — kept so every reader of "the job this
 * chat is about" reads one column pair; the messaging seam is the only writer
 * of both, in one transaction. A subjectless thread is a free-standing
 * conversation (both NULL, the CHECK below). Single-organization in Stage1
 * (internal marketplace); cross-organization scouts (Stage2) ride the
 * disclosure gate seam without a shape change.
 */
export const threads = pgTable(
  "threads",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    /** ON DELETE NO ACTION: a organization cannot be silently deleted out from under its threads. */
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id),
    subjectKind: text("subject_kind").$type<NotificationSubjectKind>(),
    subjectRef: uuid("subject_ref"),
    /**
     * When the sharing-end clock closed this room: after closure
     * the thread is a read-only record on both realms — `postMessage` refuses
     * (`thread_closed`) and no reply can be posted on either side. NULL
     * = the room is open. Written only by the messaging seam's close arm.
     */
    closedAt: timestamp("closed_at", { withTimezone: true }),
    ...timestamps,
  },
  (table) => [
    check(
      "threads_subject_both_or_neither_check",
      sql`(${table.subjectKind} IS NULL) = (${table.subjectRef} IS NULL)`,
    ),
    index("threads_organization_id_idx").on(table.organizationId),
  ],
);

/**
 * The topics of a chat, in the order they were opened. A chat is one per
 * candidate–company pair; a job is a topic inside it. Every mutual interest
 * between the pair adds one row here (`opened_at` = the clock of the write
 * that completed the mutual) and the earlier rows form the topic
 * history the product canon preserves. `threads.subject_*` is the copy of
 * the current topic (the row with the greatest `(opened_at, id)`); the
 * messaging seam writes both in one transaction and is the only writer of
 * this table (ADR-0069). `ref` is a reference, never an FK, exactly like
 * `threads.subject_ref`: a job that is later deleted leaves the record of
 * having been a topic. Rows die with their thread (CASCADE) and carry no
 * person data. `kind` carries a CHECK because two writers sit on either side
 * of the SQL boundary — the seam and the fold migration that seeded the
 * history from the pre-topic threads.
 */
export const threadTopics = pgTable(
  "thread_topics",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    /** ON DELETE NO ACTION, the `threads` posture: an organization is never deleted out from under its chats. */
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id),
    threadId: uuid("thread_id")
      .notNull()
      .references(() => threads.id, { onDelete: "cascade" }),
    kind: text("kind").$type<ThreadTopicKind>().notNull(),
    /**
     * What the topic is, by reference, never an FK: `jobs.id` for `job`,
     * `agreements.id` for `agreement` (ADR-0229) — the kind says which.
     */
    ref: uuid("ref").notNull(),
    /** The instant the chat turned to this topic — the mutual that opened it. */
    openedAt: timestamp("opened_at", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    check("thread_topics_kind_check", sql`${table.kind} IN ('job', 'agreement')`),
    // The topic order of one chat: current topic = the last row.
    index("thread_topics_thread_id_opened_at_id_idx").on(table.threadId, table.openedAt, table.id),
    // "Which pairs have had this job as a topic" — the roster, the pool's
    // contacted count, and the engagement list all ask it by job.
    // Its organization_id prefix also serves the tenancy walk (the
    // strict-prefix single-column index is retired).
    index("thread_topics_organization_id_kind_ref_idx").on(
      table.organizationId,
      table.kind,
      table.ref,
    ),
  ],
);

/**
 * What an agreement record's `answer` holds: the person's answer, or
 * `lapsed` — the sharing-end clock closed the record's chat before the person
 * answered, so the record stopped awaiting an answer it could no longer get.
 * `lapsed` is never the person's to give and never crosses a wire: every
 * reader that serves a record by its value reads a lapsed one as no record.
 */
export type AgreementRecordAnswer = AgreementAnswer | "lapsed";

/**
 * An agreement: the fact that a candidate and a company agreed on terms
 * independently of any job posting (product canon §3 6., ADR-0229). The
 * company records it in the pair's chat; the person answers "proceed with
 * this agreement" in Decisions, and the chat's topic becomes the agreement
 * (`thread_topics.kind = 'agreement'`, `ref` = this row's id). The row holds
 * NOTHING of the terms — matchwire does not read or judge the discussion —
 * only who recorded it, when, and the person's answer: history keeps the one
 * sentence that the agreement is independent of any posting. MUTABLE
 * current-state (the `candidacies` posture, not capture: the answer is
 * written once, in place). The candidate's erasure clears `person_id` (SET
 * NULL) and leaves the row: the agreement seat's selection history
 * (`candidacy_transitions`, `match_outcomes`) keeps the seat it was recorded
 * on, read by the same staff as before the erasure (ADR-0149), and a
 * person-less row names nobody — every candidate-facing read keys on
 * `person_id`, so to the candidate side it is no record. Written only by the `agreements.ts` choke
 * (`recordAgreement` / `answerAgreement` / the proposal cores / the
 * sharing-end clock's `lapseAgreementsOfClosedChats`). `thread_id` is
 * NULL while a proposal-born record (`origin = 'proposal'`, the jobless
 * proposal) awaits the person's answer; the interested answer that opens
 * (or re-topics) the pair's chat fills it. A chat-born record always names
 * its chat.
 */
export const agreements = pgTable(
  "agreements",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    /**
     * The candidate the terms are with; SET NULL once the candidate is erased
     * (or closes the candidate account) — the record stays as the seat of the
     * selection history it carries, naming nobody.
     */
    personId: uuid("person_id").references(() => persons.id, { onDelete: "set null" }),
    /**
     * The pair's chat the terms were agreed in; NULL while a proposal-born
     * record awaits its answer, filled by the interested answer that opens
     * (or re-topics) the pair's chat.
     */
    threadId: uuid("thread_id").references(() => threads.id, { onDelete: "cascade" }),
    /** Where the record came from: `chat` (the company's move in the chat) or `proposal` (the jobless proposal, pre-chat). */
    origin: text("origin").$type<AgreementOrigin>().notNull(),
    /** The staff member who recorded it; SET NULL once that person is gone. */
    recordedByPersonId: uuid("recorded_by_person_id").references(() => persons.id, {
      onDelete: "set null",
    }),
    /** The record's instant — the decision seat's `waitingSince`. */
    recordedAt: timestamp("recorded_at", { withTimezone: true }).notNull(),
    /**
     * The person's answer, or `lapsed` once the sharing-end clock closed the
     * record's chat unanswered (stamped with the closure instant); NULL while
     * the record awaits its answer.
     */
    answer: text("answer").$type<AgreementRecordAnswer>(),
    answeredAt: timestamp("answered_at", { withTimezone: true }),
    ...timestamps,
  },
  (table) => [
    check("agreements_origin_check", sql`${table.origin} IN ('chat', 'proposal')`),
    check("agreements_answer_check", sql`${table.answer} IN ('proceed', 'decline', 'lapsed')`),
    check(
      "agreements_answer_both_or_neither_check",
      sql`(${table.answer} IS NULL) = (${table.answeredAt} IS NULL)`,
    ),
    check(
      "agreements_chat_origin_thread_check",
      sql`${table.origin} <> 'chat' OR ${table.threadId} IS NOT NULL`,
    ),
    // One open record per pair: the company cannot stack a second question.
    uniqueIndex("agreements_open_unique")
      .on(table.organizationId, table.personId)
      .where(sql`${table.answer} IS NULL`),
    // Organization-leading pair index doubles as the organization FK index.
    index("agreements_organization_id_person_id_idx").on(table.organizationId, table.personId),
    index("agreements_person_id_idx").on(table.personId),
    index("agreements_thread_id_idx").on(table.threadId),
  ],
);

/**
 * A proposal request: the candidate's "please propose another job", made
 * from the pair's open chat (product canon §3 6., ADR-0231). The row holds
 * the fact only — who asked (the candidate), in which chat, when. It has NO
 * answer column and NO closed mark: the request is OPEN while the chat is
 * open and the company has made no proposal (jobs or terms, `proposeJobs`)
 * at or after `requested_at`, and the company's next proposal is what
 * closes it — read through the one predicate `openProposalRequestSql`,
 * never written, and read per reader: the candidate's side counts every
 * request and every proposal the company wrote to them, a staff reader the
 * request lines and the proposal rows of their own page of the chat
 * (ADR-0149). Append-only by its choke — `requestProposal` only inserts,
 * history keeps every request, closed ones included — and NOT by a
 * `forbid_mutation` trigger, which would refuse the erasure CASCADE: the
 * row dies with the candidate (`person_id` CASCADE), so the table stays
 * outside the append-only registry. Written
 * only by the `proposal-requests.ts` choke. `requested_at`
 * is the caller's clock, the same axis as `interests.occurred_at` /
 * `agreements.recorded_at` it is compared against.
 */
export const proposalRequests = pgTable(
  "proposal_requests",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    /** The candidate who asked. */
    personId: uuid("person_id")
      .notNull()
      .references(() => persons.id, { onDelete: "cascade" }),
    /** The pair's chat the request was made from — a request is a move of the chat. */
    threadId: uuid("thread_id")
      .notNull()
      .references(() => threads.id, { onDelete: "cascade" }),
    /** The request's instant (the caller's clock) — the boundary the next proposal closes. */
    requestedAt: timestamp("requested_at", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    // The pair's requests by instant — the open-request predicate's probe. The
    // organization prefix also serves the tenancy walk.
    index("proposal_requests_organization_id_person_id_requested_at_idx").on(
      table.organizationId,
      table.personId,
      table.requestedAt.desc(),
    ),
    index("proposal_requests_person_id_idx").on(table.personId),
    index("proposal_requests_thread_id_idx").on(table.threadId),
  ],
);

/**
 * A person's membership of a thread. `person_id` is a real FK ON DELETE
 * CASCADE: a participant row must die with
 * its person — tokens survive erasure by design, which is exactly wrong for
 * the erasable content class.
 */
export const threadParticipants = pgTable(
  "thread_participants",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id),
    threadId: uuid("thread_id")
      .notNull()
      .references(() => threads.id, { onDelete: "cascade" }),
    personId: uuid("person_id")
      .notNull()
      .references(() => persons.id, { onDelete: "cascade" }),
    role: text("role").$type<ThreadParticipantRole>().notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    unique("thread_participants_thread_id_person_id_unique").on(table.threadId, table.personId),
    index("thread_participants_organization_id_idx").on(table.organizationId),
    // person_id first: the reads that find a person's chats
    // (`conversation-inbox.ts`) bind no organization (ADR-0070), and the
    // person-erasure CASCADE probes bare person_id — both need the person_id
    // prefix; organization_id-first would leave the leading column unbound.
    index("thread_participants_person_id_organization_id_idx").on(
      table.personId,
      table.organizationId,
    ),
  ],
);

/**
 * A message. `body` is the author's own content — PII-bearing free text —
 * so `sender_person_id` is a CASCADE FK: erasure deletes the author's
 * messages (there is no canonical source to re-render a chat message from,
 * unlike `notification_deliveries`). Total order = `(created_at, id)`
 * ascending. Written only through the `postMessage` choke point.
 */
export const messages = pgTable(
  "messages",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id),
    threadId: uuid("thread_id")
      .notNull()
      .references(() => threads.id, { onDelete: "cascade" }),
    senderPersonId: uuid("sender_person_id")
      .notNull()
      .references(() => persons.id, { onDelete: "cascade" }),
    /**
     * Which hand wrote the message: `human` | `agent`. No CHECK by
     * design — the column locks, `messageOriginSchema` gates. Existing
     * rows default to `human` for compatibility with messages created by human
     * web forms.
     */
    origin: text("origin").$type<MessageOrigin>().notNull().default("human"),
    body: text("body").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    // The reads of a chat's messages bind (organization_id, thread_id): the
    // company's chat list and chat (`employer-inbox.ts`), the decision queue,
    // and the person's reads across companies (`conversation-inbox.ts`,
    // `conversation-reply-drafts.ts`, `engagements.ts`), which take the
    // organization from the chat. created_at serves the order by
    // (created_at, id). A read that binds thread_id alone reads the messages
    // or index entries of every company.
    index("messages_organization_id_thread_id_created_at_idx").on(
      table.organizationId,
      table.threadId,
      table.createdAt,
    ),
    // Referenced side of the ON DELETE CASCADE from persons; without it every
    // person erasure full-scans messages.
    index("messages_sender_person_id_idx").on(table.senderPersonId),
  ],
);

/**
 * The employer team's shared working state on a thread contains a status (unhandled / in progress / done —
 * `THREAD_WORK_STATUSES`, a plain latest-wins enum, NOT an ADR-0066 machine) and an optional assignee.
 * Keyed by THREAD, not (thread, person): team-shared queue state, never personal read markers — absent row ⇔
 * `open` + unassigned (zero-fill in reads). MUTABLE, ERASABLE operational preference, deliberately NOT capture
 * (ADR-0064): the thread CASCADE sweeps the row with its conversation, and erasing the assignee SET NULLs the
 * assignment while the status survives. Written ONLY by `saveThreadWorkstate`; candidates never read it because
 * the candidate inbox has no join to this table.
 */
export const threadWorkstates = pgTable(
  "thread_workstates",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    threadId: uuid("thread_id")
      .notNull()
      .references(() => threads.id, { onDelete: "cascade" }),
    status: text("status").$type<ThreadWorkStatus>().notNull().default("open"),
    /** The assignee; SET NULL on erasure — assignments clear, the status stays. */
    assigneePersonId: uuid("assignee_person_id").references(() => persons.id, {
      onDelete: "set null",
    }),
    ...timestamps,
  },
  (table) => [
    // ONE workstate per thread — the upsert lock of `saveThreadWorkstate`.
    unique("thread_workstates_organization_id_thread_id_unique").on(
      table.organizationId,
      table.threadId,
    ),
  ],
);

/**
 * matchwire's draft of the person's next reply in a chat — one row per
 * (chat, person), overwritten by every preparation. The row names the
 * company-side message it answers (`message_id`), and a draft STANDS only
 * while that message is still the chat's newest and the chat is open: the
 * person's (or their agent's) reply, or a further company message, makes it
 * unreadable with no delete — the next preparation overwrites it. MUTABLE,
 * ERASABLE content, deliberately NOT capture (the `messages` posture): the
 * body is derived from both sides' own words, so it dies with its chat, with
 * its owner, and with the message it answers — a company sender's erasure
 * CASCADEs through `messages` into this row, so no text derived from an erased
 * person's words survives them. Only its owner reads it, through their own
 * candidate-side participation in the chat; no company read ever
 * joins this table. Person-owned: no organization column. Written ONLY by
 * `setConversationReplyDraft` (`conversation-reply-drafts.ts`, ADR-0101).
 */
export const conversationReplyDrafts = pgTable(
  "conversation_reply_drafts",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    threadId: uuid("thread_id")
      .notNull()
      .references(() => threads.id, { onDelete: "cascade" }),
    /** The draft's owner — the chat's candidate-side participant. */
    personId: uuid("person_id")
      .notNull()
      .references(() => persons.id, { onDelete: "cascade" }),
    /** The company-side message this draft answers; the draft dies with it. */
    messageId: uuid("message_id")
      .notNull()
      .references(() => messages.id, { onDelete: "cascade" }),
    /** The draft text, plain — sendable as a message exactly as it is. */
    body: text("body").notNull(),
    /** When this text was generated (the writer's clock). */
    generatedAt: timestamp("generated_at", { withTimezone: true }).notNull(),
  },
  (table) => [
    // ONE draft per (chat, person) — the upsert anchor of setConversationReplyDraft.
    uniqueIndex("conversation_reply_drafts_thread_person_unique").on(
      table.threadId,
      table.personId,
    ),
    // Referenced sides of the two other CASCADEs: a person's erasure and a
    // message's deletion probe these columns bare.
    index("conversation_reply_drafts_person_id_idx").on(table.personId),
    index("conversation_reply_drafts_message_id_idx").on(table.messageId),
  ],
);

/**
 * A person's consent to reply assistance, which sends a company's messages
 * in the person's chats to the model provider, to draft the person's reply
 * and to find the profile sections those messages ask for (ADR-0281). A row
 * stands while `withdrawn_at` is NULL, and it counts only for the notice
 * version it names:
 * a consent given to an earlier notice no longer counts. Stopping sets
 * `withdrawn_at` once; consenting again appends a NEW row, so the times of
 * each consent and each stop stay readable while the person lives. No row
 * means the person never consented, which is every person's state until they
 * consent. MUTABLE, ERASABLE, person-owned preference, deliberately NOT
 * capture (the `candidate_standing_delegations` posture):
 * the rows die with their person. Written ONLY by `reply-assist-consent.ts`
 * (ADR-0101).
 */
export const replyAssistConsents = pgTable(
  "reply_assist_consents",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    personId: uuid("person_id")
      .notNull()
      .references(() => persons.id, { onDelete: "cascade" }),
    /** The version of the notice the person was told when they consented. */
    noticeVersion: text("notice_version").notNull(),
    grantedAt: timestamp("granted_at", { withTimezone: true }).defaultNow().notNull(),
    /** Set once when the person stops reply assistance; a standing consent has NULL here. */
    withdrawnAt: timestamp("withdrawn_at", { withTimezone: true }),
  },
  (table) => [
    // ONE standing consent per person: a repeated consent is race-safe on
    // this partial unique, and stopping frees it.
    uniqueIndex("reply_assist_consents_active_unique")
      .on(table.personId)
      .where(sql`${table.withdrawnAt} IS NULL`),
    // Referenced side of the CASCADE: a person's erasure probes this column
    // bare, and stopped rows are outside the partial unique.
    index("reply_assist_consents_person_id_idx").on(table.personId),
  ],
);

/**
 * matchwire's draft of the person's note to a company for a job the person
 * FOUND THEMSELVES (ADR-0235 §4) — one row per (person, job),
 * overwritten each time the person asks for a draft on the job page while no match card of
 * the pair stands. A job that reached the person as a match keeps its draft
 * on the card (`match_cards.draft`); a row here never makes a card, so the
 * company never reads the person as a match because of it. MUTABLE, ERASABLE
 * content, deliberately NOT capture (the `conversation_reply_drafts`
 * posture): it dies with its owner and with its job, and nothing else
 * deletes it — sending or withdrawing an interest, or a card arriving later,
 * leaves the row where it is. Only its owner reads it (the job page's box and
 * the candidate MCP read `get_interest_note_draft`); no company read ever
 * joins this table. Person-owned: no organization column. Written ONLY by
 * `setInterestNoteDraft` (`interest-note-drafts.ts`, ADR-0101).
 */
export const interestNoteDrafts = pgTable(
  "interest_note_drafts",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    /** The draft's owner. */
    personId: uuid("person_id")
      .notNull()
      .references(() => persons.id, { onDelete: "cascade" }),
    /** The job the note would go to; the draft dies with it. */
    jobId: uuid("job_id")
      .notNull()
      .references(() => jobs.id, { onDelete: "cascade" }),
    /** The draft text, plain — sendable as an interest note exactly as it is. */
    body: text("body").notNull(),
    /** When this text was generated (the writer's clock). */
    generatedAt: timestamp("generated_at", { withTimezone: true }).notNull(),
  },
  (table) => [
    // ONE draft per (person, job) — the upsert anchor of setInterestNoteDraft;
    // its leading column also serves the person's erasure probe.
    uniqueIndex("interest_note_drafts_person_job_unique").on(table.personId, table.jobId),
    // Referenced side of the job's CASCADE: a job's deletion probes it bare.
    index("interest_note_drafts_job_id_idx").on(table.jobId),
    // The draft must be sendable as it is: `INTEREST_NOTE_MAX_LENGTH`.
    check("interest_note_drafts_body_check", sql`char_length(${table.body}) BETWEEN 1 AND 2000`),
  ],
);

/**
 * A fact the company asked the person for in a chat — one row per
 * (person, message, profile section): "this company-side message asks for the
 * fact this section holds". The row carries ids and a section, NEVER the
 * question's words (bodies are erasable content and are never copied out of
 * `messages`). Whether the ask STANDS is decided at read time, never stored:
 * it stands only while the person's side has sent nothing after that message,
 * the chat is open, the person has not passed on the chat's topic and has not
 * refused the company — so no delete ever runs, and a company's further
 * messages change nothing.
 * Additive (a re-read never drops an earlier ask) yet deliberately NOT
 * capture: it is derived from the company's words, so it dies with its chat,
 * with its owner, and with the message it names — a company sender's erasure
 * CASCADEs through `messages` into this row. Only the person's own suggestion
 * read joins it; no company read ever does. Person-owned: no organization
 * column. Written ONLY by `recordConversationAskedFacts`
 * (`conversation-asked-facts.ts`, ADR-0101).
 */
export const conversationAskedFacts = pgTable(
  "conversation_asked_facts",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    threadId: uuid("thread_id")
      .notNull()
      .references(() => threads.id, { onDelete: "cascade" }),
    /** Whom the company asked — the chat's candidate-side participant. */
    personId: uuid("person_id")
      .notNull()
      .references(() => persons.id, { onDelete: "cascade" }),
    /** The company-side message that asks; the row dies with it. */
    messageId: uuid("message_id")
      .notNull()
      .references(() => messages.id, { onDelete: "cascade" }),
    /** The profile section holding the asked fact (`UNANSWERED_QUESTION_SECTION_IDS`). */
    sectionId: text("section_id").$type<UnansweredQuestionSectionId>().notNull(),
    /** When the ask was recorded (the writer's clock). */
    recordedAt: timestamp("recorded_at", { withTimezone: true }).notNull(),
  },
  (table) => [
    // ONE row per (person, message, section) — the writer's do-nothing anchor,
    // and the person-leading index the suggestion read and an erasure probe.
    uniqueIndex("conversation_asked_facts_person_message_section_unique").on(
      table.personId,
      table.messageId,
      table.sectionId,
    ),
    // Referenced sides of the two other CASCADEs: a chat's deletion and a
    // message's deletion probe these columns bare.
    index("conversation_asked_facts_thread_id_idx").on(table.threadId),
    index("conversation_asked_facts_message_id_idx").on(table.messageId),
    check(
      "conversation_asked_facts_section_id_check",
      sql`${table.sectionId} IN (${sql.raw(UNANSWERED_QUESTION_SECTION_IDS.map((section) => `'${section}'`).join(", "))})`,
    ),
  ],
);

/**
 * A share request (ADR-0163) — one employer ask for one
 * shareable on the (organization, job, person) pair axis (one axis covers
 * every candidacy of the pair).
 * The asked `kind` is a material kind OR a subject kind (`identity` — the
 * person's name; one grammar for every shareable, D-038). Five origins
 * share the object: `declaration` rows are generated from the job posting's
 * declared submission materials at milestone reach, `adhoc` rows are filed
 * by a staff member from the selection room, `offer` rows are the
 * platform's own identity ask when a candidacy reaches `offered` while the
 * name is still closed (the floor under acceptance, ADR-0200), `interview`
 * rows are its contact asks at a confirmed interview, and `company_stage`
 * rows are its asks for the name or a contact channel at the stage the
 * organization set (`organizations.name_request_stage` /
 * `contact_request_stage`). MUTABLE,
 * ERASABLE working state, deliberately NOT capture (the `interview_slots`
 * posture); a request is a TRANSACTION beside the consent streams —
 * fulfilment lands as an ordinary grant on the asked subject's own stream
 * (`company_granted` for a material, `consent_records` for the name),
 * declining writes NO consent event (only this row's status). The `note` is
 * a plain column, not a message ref: requests are filed from thread-less
 * faces and the whole row CASCADEs with its person, so erasability holds
 * without a spine. A new round is a NEW row; only the `open` partial unique
 * constrains multiplicity. Written ONLY through the
 * `src/material-requests.ts` choke points.
 */
export const materialRequests = pgTable(
  "material_requests",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    /** The seat's job; null when the ask rides the agreed terms (ADR-0229). */
    jobId: uuid("job_id").references(() => jobs.id, { onDelete: "cascade" }),
    /** The seat's agreed terms — the ask dies with the record; null on a job seat. */
    agreementId: uuid("agreement_id").references(() => agreements.id, { onDelete: "cascade" }),
    personId: uuid("person_id")
      .notNull()
      .references(() => persons.id, { onDelete: "cascade" }),
    /** `declaration` | `adhoc` | `offer` | `interview` | `company_stage` — Zod-enforced at the choke points, plain text here. */
    origin: text("origin").$type<MaterialRequestOrigin>().notNull(),
    /** Share the schema's set of material and subject kinds. */
    kind: text("kind").$type<MaterialRequestKind>().notNull(),
    /** Free text naming or narrowing a material ask — REQUIRED for kind `other` (its name), optional for the other material kinds, NULL on subject kinds. */
    detail: text("detail"),
    /** The declared stage a `declaration` row was generated for; NULL on every other origin. */
    stage: text("stage").$type<JobMaterialStage>(),
    /** The requester's word to the candidate — `adhoc` rows only. */
    note: text("note"),
    /** The filing staff member (`adhoc`); SET NULL on erasure — the ask stands. */
    requestedByPersonId: uuid("requested_by_person_id").references(() => persons.id, {
      onDelete: "set null",
    }),
    /** `open` | `fulfilled` | `declined` — `MATERIAL_REQUEST_TRANSITIONS` at the choke points. */
    status: text("status").$type<MaterialRequestStatus>().notNull().default("open"),
    /** How a fulfilled row was answered (`grant` | `delegation`); NULL otherwise. */
    resolution: text("resolution").$type<MaterialRequestResolution>(),
    /** The candidate's optional word accompanying a decline; non-NULL only on declined rows. */
    declineNote: text("decline_note"),
    /**
     * The material a `grant` resolution shared (`profile_import_sources.id`)
     * — deliberately NO FK (the ADR-0159 posture): the answered fact
     * survives the material's later deletion; a dangling id is the designed
     * post-deletion state, never an error. Read by the pair and person-axis
     * request projections (`listMaterialRequestsForPair`,
     * `listMaterialRequestsPage`), which leftJoin the material's current
     * label for both rooms' resolved rows and the MCP request rows — a
     * dangling id renders as "deleted".
     */
    resolvedMaterialId: uuid("resolved_material_id"),
    resolvedAt: timestamp("resolved_at", { withTimezone: true }),
    ...timestamps,
  },
  (table) => [
    // The seat names exactly one thing — the `requisitions_seat_check` posture; a
    // declared ask is generated from a posting, so it never rides the agreed terms.
    check(
      "material_requests_seat_check",
      sql`num_nonnulls(${table.jobId}, ${table.agreementId}) = 1`,
    ),
    check(
      "material_requests_declaration_seat_check",
      sql`${table.origin} <> 'declaration' OR ${table.jobId} IS NOT NULL`,
    ),
    check(
      "material_requests_origin_check",
      sql`${table.origin} IN ('declaration', 'adhoc', 'offer', 'interview', 'company_stage')`,
    ),
    // The organization's stage asks for the name or a contact channel, never a document.
    check(
      "material_requests_company_stage_kind_check",
      sql`${table.origin} <> 'company_stage' OR ${table.kind} IN ('identity', 'email', 'phone')`,
    ),
    check(
      "material_requests_kind_check",
      sql`${table.kind} IN ('work_history', 'resume', 'portfolio', 'other', 'identity', 'email', 'phone')`,
    ),
    check(
      "material_requests_status_check",
      sql`${table.status} IN ('open', 'fulfilled', 'declined')`,
    ),
    check(
      "material_requests_stage_check",
      sql`${table.stage} IS NULL OR ${table.stage} IN ('match', 'scheduling', 'interview_passed')`,
    ),
    check(
      "material_requests_resolution_check",
      sql`${table.resolution} IS NULL OR ${table.resolution} IN ('grant', 'delegation')`,
    ),
    // Require a detail for `other` and a stage for declarations. Only ad hoc rows may
    // have notes. Keep resolution timestamps consistent with their statuses.
    check(
      "material_requests_detail_presence_check",
      sql`${table.kind} <> 'other' OR ${table.detail} IS NOT NULL`,
    ),
    check(
      "material_requests_stage_presence_check",
      sql`(${table.origin} = 'declaration') = (${table.stage} IS NOT NULL)`,
    ),
    // A subject ask is never declared by a posting, carries no narrowing
    // detail (the subject IS its name), and resolves to no material — its
    // answer lives on the subject's own ledger (consent_records for the
    // name, contact_share_records for a contact channel).
    check(
      "material_requests_subject_kind_check",
      sql`${table.kind} NOT IN ('identity', 'email', 'phone') OR (${table.origin} <> 'declaration' AND ${table.detail} IS NULL AND ${table.stage} IS NULL AND ${table.resolvedMaterialId} IS NULL)`,
    ),
    check(
      "material_requests_note_origin_check",
      sql`${table.note} IS NULL OR ${table.origin} = 'adhoc'`,
    ),
    check(
      "material_requests_resolution_presence_check",
      sql`(${table.status} = 'fulfilled') = (${table.resolution} IS NOT NULL)`,
    ),
    check(
      "material_requests_decline_note_check",
      sql`${table.declineNote} IS NULL OR ${table.status} = 'declined'`,
    ),
    check(
      "material_requests_resolved_at_presence_check",
      sql`(${table.status} <> 'open') = (${table.resolvedAt} IS NOT NULL)`,
    ),
    // Prevent duplicate requests: at most ONE open request per pair × kind (× detail) —
    // concurrent filings are decided by the DB, not a read-then-write race.
    uniqueIndex("material_requests_open_unique")
      .on(
        table.organizationId,
        table.jobId,
        table.personId,
        table.kind,
        sql`COALESCE(${table.detail}, '')`,
      )
      .where(sql`${table.status} = 'open'`),
    // A declared ask generates ONCE per pair × declaration; declined rows sit
    // OUTSIDE the predicate (they once let the candidate's apply-time
    // designation stack a born-fulfilled round over a decline — that
    // path retired with the application door, and no automation
    // re-files over a decline now). "Never auto-regenerate over a decline"
    // (ADR-0109) lives in the choke's any-status exclusion check
    // (`evaluateDeclaredMaterialRequests`); re-asking stays a human adhoc round.
    uniqueIndex("material_requests_declaration_unique")
      .on(
        table.organizationId,
        table.jobId,
        table.personId,
        table.kind,
        sql`COALESCE(${table.detail}, '')`,
        table.stage,
      )
      .where(sql`${table.origin} = 'declaration' AND ${table.status} <> 'declined'`),
    // The offer floor files its identity ask ONCE per pair × job (ADR-0200):
    // an offer is one event, and its ask is neither regenerated over a
    // decline nor repeated by a second reach — a later re-ask is a staff
    // member's adhoc round.
    uniqueIndex("material_requests_offer_unique")
      .on(table.organizationId, table.jobId, table.personId, table.kind)
      .where(sql`${table.origin} = 'offer'`),
    // The agreed-terms seat's pair of the two locks above (a NULL job_id
    // collides with nothing in a unique index): one open ask per pair × kind
    // (× detail) per agreement, and the offer floor's identity ask once per
    // pair × agreement.
    uniqueIndex("material_requests_agreement_open_unique")
      .on(
        table.organizationId,
        table.agreementId,
        table.personId,
        table.kind,
        sql`COALESCE(${table.detail}, '')`,
      )
      .where(sql`${table.status} = 'open' AND ${table.agreementId} IS NOT NULL`),
    uniqueIndex("material_requests_agreement_offer_unique")
      .on(table.organizationId, table.agreementId, table.personId, table.kind)
      .where(sql`${table.origin} = 'offer' AND ${table.agreementId} IS NOT NULL`),
    index("material_requests_agreement_id_idx").on(table.agreementId),
    // The interview confirmation files its contact asks ONCE per pair × job
    // × channel (the offer floor's shape): a confirmation is one
    // event per pair × job — a re-confirm after a cancel, a reschedule, or
    // a second round neither regenerates over a decline nor repeats the
    // ask; a later re-ask is a staff member's adhoc round.
    uniqueIndex("material_requests_interview_unique")
      .on(table.organizationId, table.jobId, table.personId, table.kind)
      .where(sql`${table.origin} = 'interview'`),
    // The organization's stage asks ONCE per organization × person × item while
    // such an ask is open or declined, on whichever seat reached the stage:
    // two reaches that race file one row. A fulfilled row leaves the
    // predicate, so a later selection can ask again once the item has closed.
    // The rule over every origin (an open or declined ask of any origin stops
    // the filing) is the choke's read in `fileCompanyStageRequests`.
    uniqueIndex("material_requests_company_stage_unique")
      .on(table.organizationId, table.personId, table.kind)
      .where(sql`${table.origin} = 'company_stage' AND ${table.status} <> 'fulfilled'`),
    // The candidate decision arm (open × person, waiting-since order).
    index("material_requests_person_idx").on(
      table.personId,
      table.status,
      table.createdAt,
      table.id,
    ),
    // The room's pair-scoped state list (both faces).
    index("material_requests_pair_idx").on(
      table.organizationId,
      table.jobId,
      table.personId,
      table.createdAt,
    ),
  ],
);

// ---------------------------------------------------------------------------
// Talent-pool seam — one organization-scoped collection primitive with
// three faces (`kind`: target / pool / watchlist) plus its membership rows.
// Both tables are MUTABLE, ERASABLE working state, deliberately NOT capture:
// membership FKs `persons` ON DELETE CASCADE
// so erasure removes a person from every pool structurally — no unlinkable
// ghost entries. Written ONLY through the `src/talent-pools.ts` choke points;
// pools are employer-internal and no pool write publishes notifications,
// records interests, or records impressions.
// ---------------------------------------------------------------------------

/**
 * A named, organization-scoped collection of the organization's candidates.
 * `kind` is derived by the choke points (`talent-pools.ts`): `target` vs
 * `pool` from whether a `job_id` is set, `watchlist` by its own arm —
 * `talentPoolKindSchema` is the contract-side vocabulary
 * (text column, never a PG enum — ADR-0091 posture). The CHECKs make the shape
 * total: a `target` pool is exactly a job-anchored one, and the watchlist
 * never carries an auto-add rule. At most ONE watchlist per organization (a
 * partial unique index) — ★ always has exactly one destination.
 */
export const talentPools = pgTable(
  "talent_pools",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    kind: text("kind").$type<TalentPoolKind>().notNull(),
    name: text("name").notNull(),
    /** The job anchor — set ⇔ `kind = 'target'` (CHECK below); dies with the job. */
    jobId: uuid("job_id").references(() => jobs.id, { onDelete: "cascade" }),
    ...timestamps,
  },
  (table) => [
    unique("talent_pools_organization_id_name_unique").on(table.organizationId, table.name),
    // ONE system watchlist per organization — the lazy-create race collapses onto
    // the winner (`ON CONFLICT DO NOTHING` + re-read in `addToWatchlist`).
    uniqueIndex("talent_pools_organization_watchlist_unique")
      .on(table.organizationId)
      .where(sql`${table.kind} = 'watchlist'`),
    check(
      "talent_pools_target_job_check",
      sql`(${table.kind} = 'target') = (${table.jobId} IS NOT NULL)`,
    ),
  ],
);

/**
 * A person's membership of a pool. `person_id` is a real foreign key with
 * DELETE CASCADE because this is mutable working state, not capture: erasure
 * removes the person from every pool structurally.
 * `source` is the provenance seat (`manual` is the whole vocabulary today —
 * additive-only, validated at the choke points); the organization-leading
 * unique is the idempotency lock — a re-add is a no-op, never a duplicate.
 */
export const talentPoolMembers = pgTable(
  "talent_pool_members",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    poolId: uuid("pool_id")
      .notNull()
      .references(() => talentPools.id, { onDelete: "cascade" }),
    personId: uuid("person_id")
      .notNull()
      .references(() => persons.id, { onDelete: "cascade" }),
    source: text("source").$type<TalentPoolMemberSource>().notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    // ONE membership per (organization, pool, person) — the idempotency lock.
    unique("talent_pool_members_organization_id_pool_id_person_id_unique").on(
      table.organizationId,
      table.poolId,
      table.personId,
    ),
  ],
);

/**
 * Organization-level per-candidate evaluation: one grade axis (S/A/B) and one short note as mutable, erasable
 * working state — the `talent_pools` posture, deliberately NOT capture. `person_id` is a real FK ON DELETE
 * CASCADE: erasure removes the evaluation row structurally (comment free text must die with the person,
 * ADR-0069). ONE evaluation per (organization, person) — person-level triage, never per-pool/per-job. The grade CHECK
 * locks the stored rungs; the vocabulary itself stays a text column validated by Zod (ADR-0091 posture).
 */
export const candidateEvaluations = pgTable(
  "candidate_evaluations",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    personId: uuid("person_id")
      .notNull()
      .references(() => persons.id, { onDelete: "cascade" }),
    /** S | A | B, NULL = ungraded (a note alone does NOT count as evaluated). */
    grade: text("grade").$type<EvaluationGrade>(),
    /** Short note — erasable free text, NEVER copied into capture. */
    note: text("note").notNull().default(""),
    ...timestamps,
  },
  (table) => [
    // ONE evaluation per (organization, person) — the upsert lock.
    unique("candidate_evaluations_organization_id_person_id_unique").on(
      table.organizationId,
      table.personId,
    ),
    check("candidate_evaluations_grade_check", sql`${table.grade} IN ('S', 'A', 'B')`),
  ],
);

/**
 * Agent activity event: the candidate-side job scan's pre-funnel activity — `considered` (entered consideration) /
 * `frame_matched` (conditions matched) — feeding the candidate report's funnel head. CAPTURE (ADR-0064):
 * append-only via the shared
 * `forbid_mutation()` trigger (migration 0048), PII-free — the person appears only as an opaque `person_token`,
 * deliberately with no persons FK. The choke point accepts `person_id` and resolves the token before writing.
 * The only writer is `recordAgentActivityEventsIfNew` (`packages/db/src/agent-activity.ts`,
 * ADR-0101-registered); the production writers are two paths — the daily scan (`candidate-agent-scan.ts`)
 * and the job-publish fan-out (`candidate-agent-job-fan.ts`).
 */
export const agentActivityEvents = pgTable(
  "agent_activity_events",
  {
    ...orgCaptureColumns,
    /** The candidate's `subject_token` (opaque, never FK'd). */
    personToken: uuid("person_token").notNull(),
    /** The closed activity kind (`agentActivityKindSchema`). */
    kind: text("kind").$type<AgentActivityKind>().notNull(),
    /** The considered job — opaque, no FK (capture outlives the job). */
    jobId: uuid("job_id").notNull(),
  },
  (table) => [
    // Supports the report read model's person-window scan.
    index("agent_activity_events_organization_person_token_occurred_at_idx").on(
      table.organizationId,
      table.personToken,
      table.occurredAt,
    ),
    // The dedupe anchor. "The agent considered this job for this
    // person" is a ONE-TIME fact, so re-scanning must not append a second
    // row — the truth lives in the constraint, not in the caller's discipline
    // (a re-fire overlapping the previous run is a TOCTOU otherwise).
    // `occurred_at` is deliberately NOT in the key: the first consideration
    // instant is the fact.
    uniqueIndex("agent_activity_events_person_kind_job_unique").on(
      table.organizationId,
      table.personToken,
      table.kind,
      table.jobId,
    ),
  ],
);

/**
 * Each assessment records material gaps and unanswered facts for one organization, job and person.
 * No model writes this row. The reader drops unknown keys from older payloads.
 *
 * MUTABLE, ERASABLE work product — never capture: the `interview_slots` posture, one row per pair (a
 * pair-axis UNIQUE), every FK CASCADE, and NO `forbid_mutation` trigger. Materials change ⇒ the row is rebuilt
 * (`onConflictDoUpdate` on the pair, short-circuited by `input_digest`); an audit trail this is not.
 *
 * Writes go ONLY through `packages/db/src/candidate-job-assessments.ts` (ADR-0101 registration).
 */
export const candidateJobAssessments = pgTable(
  "candidate_job_assessments",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    jobId: uuid("job_id")
      .notNull()
      .references(() => jobs.id, { onDelete: "cascade" }),
    /** Real FK (not a token): the assessment is candidate-derived and rides the person's erasure. */
    personId: uuid("person_id")
      .notNull()
      .references(() => persons.id, { onDelete: "cascade" }),
    /** `candidateJobAssessmentPayloadSchema` — material gaps and unanswered facts. */
    payload: jsonb("payload").notNull(),
    /** SHA-256 over the assessment inputs, including the four comparisons. An unchanged digest leaves the row untouched. */
    inputDigest: text("input_digest").notNull(),
    generatedAt: timestamp("generated_at", { withTimezone: true }).notNull(),
    ...createdAtOnly,
  },
  (table) => [
    // ONE assessment per (organization, job, person) pair. The truth is the constraint, not the
    // caller's discipline: a concurrent run races here and both land on the same row.
    uniqueIndex("candidate_job_assessments_pair_unique").on(
      table.organizationId,
      table.jobId,
      table.personId,
    ),
    // Delete-path leading indexes (a persons / jobs FK column of a table that grows person × job).
    index("candidate_job_assessments_person_id_idx").on(table.personId),
    index("candidate_job_assessments_job_id_idx").on(table.jobId),
    // The per-person read the decision seat and the ask rules walk.
    index("candidate_job_assessments_organization_person_id_idx").on(
      table.organizationId,
      table.personId,
    ),
  ],
);

/**
 * Evaluation criteria derived from ONE version of the job's brief: the structured face of
 * the brief's free-text meet/decline
 * fields, at most 8 one-sentence criteria (`jobBriefCriteriaPayloadSchema`).
 * One row per (job, brief version) — old versions are retained so a stored
 * fit report can always resolve the exact criteria text it judged.
 *
 * MUTABLE, ERASABLE work product — never capture: the
 * `candidate_job_assessments` posture (no `forbid_mutation` trigger, not in
 * the capture-partition universe); rebuilt when the derivation prompt or
 * digest inputs change. No person-referencing columns (`no_person_data`).
 * Brief-derived text NEVER leaves the employer realm — same disclosure
 * boundary as `job_briefs`. Writes go ONLY through
 * `packages/db/src/job-brief-criteria.ts` (ADR-0101 registration).
 */
export const jobBriefCriteria = pgTable(
  "job_brief_criteria",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    jobId: uuid("job_id")
      .notNull()
      .references(() => jobs.id, { onDelete: "cascade" }),
    /** Which `job_brief_versions.version` these criteria were derived from. */
    briefVersion: integer("brief_version").notNull(),
    /** `jobBriefCriteriaPayloadSchema` — the criteria. */
    payload: jsonb("payload").notNull(),
    /** sha256 over the derivation inputs; an unchanged digest skips the LLM entirely. */
    inputDigest: text("input_digest").notNull(),
    modelId: text("model_id").notNull(),
    ...createdAtOnly,
  },
  (table) => [
    uniqueIndex("job_brief_criteria_job_version_unique").on(table.jobId, table.briefVersion),
    index("job_brief_criteria_organization_id_idx").on(table.organizationId),
  ],
);

/**
 * The per-(person × job) criteria judgment report: one verdict per
 * derived criterion with at most one seated profile-sourced evidence
 * sentence each, plus the deterministic fold word
 * (`jobFitReportPayloadSchema`). The payload's verdicts are statements about
 * the STORED (brief version, profile version) pair — the inspection
 * surface's version summary renders exactly that, so live drift stays visible.
 *
 * MUTABLE, ERASABLE work product — never capture: the
 * `candidate_job_assessments` posture, one row per pair with the same UNIQUE
 * shape, every FK CASCADE, NO `forbid_mutation` trigger. Real `person_id` FK
 * (not a token): the evidence is candidate-derived free text and rides the
 * person's erasure. Writes go ONLY through
 * `packages/db/src/job-fit-reports.ts` (ADR-0101 registration).
 */
export const jobFitReports = pgTable(
  "job_fit_reports",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    jobId: uuid("job_id")
      .notNull()
      .references(() => jobs.id, { onDelete: "cascade" }),
    personId: uuid("person_id")
      .notNull()
      .references(() => persons.id, { onDelete: "cascade" }),
    /** `jobFitReportPayloadSchema` — versions, disclosure stage, judgments, reading. */
    payload: jsonb("payload").notNull(),
    /** sha256 over (criteria digest, profile version, locale); unchanged digest skips the LLM. */
    inputDigest: text("input_digest").notNull(),
    modelId: text("model_id").notNull(),
    generatedAt: timestamp("generated_at", { withTimezone: true }).notNull(),
    ...createdAtOnly,
  },
  (table) => [
    uniqueIndex("job_fit_reports_pair_unique").on(
      table.organizationId,
      table.jobId,
      table.personId,
    ),
    // Delete-path leading indexes (a persons / jobs FK column of a table that grows person × job). Both readers
    // (`getJobFitReport`'s pair read and `countJobFitReadings`) bind `job_id`
    // and are served by the pair UNIQUE.
    index("job_fit_reports_person_id_idx").on(table.personId),
    index("job_fit_reports_job_id_idx").on(table.jobId),
    // The strict payload schema cannot read a report that carries this key. An earlier release
    // wrote it and can still run while a deploy migrates first, so the table refuses that write.
    check("job_fit_reports_payload_dropped_check", sql`(${table.payload} -> 'dropped') IS NULL`),
  ],
);

/**
 * The consumption lanes of the daily LLM spend ledger (ADR-0199) —
 * attribution for observation and tuning, never per-lane child budgets.
 * `candidate_assessment` is the drafts the worker prepares for a candidate.
 * Nothing spends `person_cycle` any more; stored rows still carry it.
 * `occupation_normalize` is the nightly occupation
 * tidy: one attempt per batch of typed words. `import_structuring`
 * is every model call an import makes in the worker: the structuring and its
 * one length re-run on the person side and the organization side alike, and
 * the self-introduction draft the person side grows on top. The calls
 * that a person's or a staff member's own action starts, on a screen
 * or over MCP, are named by the action: `rewrite` (polishing text and
 * rewriting it on request, every field on both sides), `draft_request` (drafting a note
 * or a chat message), `search_interpretation` (the free-text search
 * query), `brief_guide` (the advice after a brief is saved),
 * `condition_compile` (one attempt per sentence when a private or a job
 * condition is added) and `availability_note` (turning a person's own words
 * about times into availability).
 */
export const LLM_SPEND_LANES = [
  "candidate_assessment",
  "fit_judgement",
  "criteria_derivation",
  "brief_revision",
  "person_cycle",
  "occupation_normalize",
  "import_structuring",
  "rewrite",
  "draft_request",
  "search_interpretation",
  "brief_guide",
  "condition_compile",
  "availability_note",
] as const;
export type LlmSpendLane = (typeof LLM_SPEND_LANES)[number];

/**
 * The service-wide daily LLM spend ledger (ADR-0199): one row per
 * (day × lane), counting measured LLM ATTEMPTS after the fact — successes
 * and failures alike. Observation only: nothing reads it to stop a run; the
 * `lane` axis attributes the spend. `day` is the day LABEL `llmBudgetDay`
 * derives (07:00 JST boundary = 22:00 UTC), not the calendar date of the
 * write instant.
 *
 * MUTABLE operational counter — never capture, and no person data anywhere:
 * the ledger is an internal operating-cost counter, never a customer-facing
 * quota (ADR-0133's billing boundary stays untouched). Consumed by atomic
 * increment (`onConflictDoUpdate` on the pair — concurrent runs race here and
 * both land on the same row; the truth lives in the constraint).
 *
 * Writes go ONLY through `packages/db/src/llm-spend-ledger.ts` (ADR-0101
 * registration).
 */
export const llmSpendLedger = pgTable(
  "llm_spend_ledger",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    /** The budget-day label (07:00 JST boundary) — see `llmBudgetDay`. */
    day: date("day").notNull(),
    /** The consuming lane (`LLM_SPEND_LANES`; text, never a PG enum). */
    lane: text("lane").$type<LlmSpendLane>().notNull(),
    /** Measured LLM attempts recorded for this (day, lane) so far. */
    count: integer("count").notNull().default(0),
    ...createdAtOnly,
  },
  (table) => [uniqueIndex("llm_spend_ledger_day_lane_unique").on(table.day, table.lane)],
);

/**
 * The per-person daily SMS send-attempt ledger (ADR-0213): one row per
 * (day × person), counting send ATTEMPTS — successes and failures alike,
 * because a failed attempt still bills at the provider. `day` is the SAME
 * day label the LLM spend ledger keys on (`llmBudgetDay`, 07:00 JST
 * boundary = 22:00 UTC): one clock for every daily cost ledger.
 * Deliberately free of destination numbers and message bodies — the
 * (day, person) pair is the whole story, so the toll-fraud guardrail adds
 * zero PII.
 *
 * MUTABLE operational counter — never capture. Person-owned: rows die with
 * their person (`ON DELETE CASCADE`). Consumed by atomic increment
 * (`onConflictDoUpdate` on the pair — concurrent sends race here and both
 * land on the same row; the truth lives in the constraint).
 *
 * Writes go ONLY through `packages/db/src/sms-spend-ledger.ts` (ADR-0101
 * registration).
 */
export const smsSpendLedger = pgTable(
  "sms_spend_ledger",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    /** The budget-day label (07:00 JST boundary) — see `llmBudgetDay`. */
    day: date("day").notNull(),
    /** The person whose daily send cap this row counts. */
    personId: uuid("person_id")
      .notNull()
      .references(() => persons.id, { onDelete: "cascade" }),
    /** SMS send attempts recorded for this (day, person) so far. */
    count: integer("count").notNull().default(0),
    ...createdAtOnly,
  },
  (table) => [
    uniqueIndex("sms_spend_ledger_day_person_unique").on(table.day, table.personId),
    // Delete-path leading index (a persons / jobs FK column of a table that grows person × job).
    index("sms_spend_ledger_person_id_idx").on(table.personId),
  ],
);

/**
 * Precomputed match rankings (ADR-0072): the stored FORWARD ranking
 * of one source — a person's top jobs (`person_to_job`) or a job's top
 * persons (`job_to_person`) — exactly as the reciprocal content-RRF engine
 * computed it, so serving reads a standing instead of retrieving. Derived
 * MATERIAL, never a cache and never capture (ADR-0018's cache boundary):
 * every shown row still goes through `recordImpressions`, and this table
 * substitutes for no impression. One row per (direction, person, job);
 * `direction` names whose ranking the row belongs to, so the SAME pair can
 * hold one row per side. Writes go ONLY through
 * `packages/db/src/match-rankings.ts`, as a whole-source replace inside one
 * transaction (ADR-0101 registration).
 *
 * MUTABLE, ERASABLE work product — the `job_fit_reports` posture: every FK
 * CASCADE, NO `forbid_mutation` trigger. Real `person_id` FK (not a token):
 * the stored `sections` carry resume-derived snippets on the job→person
 * side, so the rows ride the person's erasure.
 */
export const matchRankings = pgTable(
  "match_rankings",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    /** Whose forward ranking the row belongs to: `person_to_job` (the person's table) or `job_to_person` (the job's). */
    direction: text("direction").$type<"person_to_job" | "job_to_person">().notNull(),
    /** The organization owning `job_id` — resolved by the writer from `jobs.organization_id` inside the transaction, never caller-supplied. */
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    personId: uuid("person_id")
      .notNull()
      .references(() => persons.id, { onDelete: "cascade" }),
    jobId: uuid("job_id")
      .notNull()
      .references(() => jobs.id, { onDelete: "cascade" }),
    /** 0-based position in the source's forward ranking. */
    rank: integer("rank").notNull(),
    /** Normalized forward retrieval score in (0, 1] — the `impressions.score` scale. */
    forwardScore: real("forward_score").notNull(),
    /** The pre-normalization fused RRF score. */
    fusedScore: real("fused_score").notNull(),
    /** Number of fused rankings (the RRF normalization denominator input). */
    rankingCount: integer("ranking_count").notNull(),
    /** Retrieval stages that produced the fused ranking: `["dense"]` or `["dense", "bm25"]`. */
    retrievers: jsonb("retrievers").$type<("dense" | "bm25")[]>().notNull(),
    /** `matchRankingEvidenceSchema`'s `sections` — the strongest sections, at most five, each with a snippet of at most 160 characters. */
    sections: jsonb("sections").$type<MatchRankingEvidence["sections"]>().notNull(),
    /** The person's `profile_versions.version` when the ranking was computed; null when none existed. */
    profileVersion: integer("profile_version"),
    /** The job's `job_versions.version` when the ranking was computed; null when none existed. */
    jobVersion: integer("job_version"),
    /** The ranker base segment the computation ran under, stored verbatim (the grammar check belongs to the computing caller). */
    rankerVersion: text("ranker_version").notNull(),
    computedAt: timestamp("computed_at", { withTimezone: true }).notNull(),
    ...createdAtOnly,
  },
  (table) => [
    // The forward read of a person's table (and the reverse standing of a job's).
    uniqueIndex("match_rankings_direction_pair_unique").on(
      table.direction,
      table.personId,
      table.jobId,
    ),
    // The forward read of a job's table (and the reverse standing of a person's): the counterpart-side IN read.
    index("match_rankings_direction_job_id_person_id_idx").on(
      table.direction,
      table.jobId,
      table.personId,
    ),
    // Delete-path leading indexes (a persons / jobs FK column of a table that grows person × job): person_id
    // is second in the pair UNIQUE, job_id second in the counterpart read.
    index("match_rankings_person_id_idx").on(table.personId),
    index("match_rankings_job_id_idx").on(table.jobId),
  ],
);

/**
 * Brief-revision proposals: the accumulated decline reasons and evaluation notes of ONE job, folded
 * by the daily scan into a HUMAN-APPROVABLE edit proposal — never applied without approval.
 * One work-product row per generation: the `brief_version` it presupposes, the
 * seated `payload` (refs-only evidence — note text stays with its erasable source rows), the `input_digest`
 * (brief version + evidence id/time series + locale — the same-grounds re-proposal stop), and the decision
 * (`status`/`decided_at`). The partial
 * unique keeps AT MOST ONE pending proposal per job ("propose in one batch", mechanized). MUTABLE, ERASABLE,
 * org-owned — never capture. No person-referencing columns (`no_person_data`). The vocabulary never crosses to
 * the candidate side: no candidate-facing wire field, no MCP contract, no notification. Written ONLY by the
 * `job-brief-revision-proposals.ts` choke module; approval composes and saves through `saveJobBrief` in the
 * SAME transaction, so the ADR-0146 lint and the version row stay on the one entry path.
 */
export const jobBriefRevisionProposals = pgTable(
  "job_brief_revision_proposals",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    jobId: uuid("job_id")
      .notNull()
      .references(() => jobs.id, { onDelete: "cascade" }),
    /** The brief version the proposal edits — approval refuses when the brief moved past it. */
    briefVersion: integer("brief_version").notNull(),
    payload: jsonb("payload").notNull(),
    inputDigest: text("input_digest").notNull(),
    modelId: text("model_id").notNull(),
    generatedAt: timestamp("generated_at", { withTimezone: true }).notNull(),
    /** pending | approved | dismissed | superseded — boundary-parsed on read. */
    status: text("status").notNull().default("pending"),
    decidedAt: timestamp("decided_at", { withTimezone: true }),
    ...timestamps,
  },
  (table) => [
    // AT MOST ONE pending proposal per job — creation supersedes-or-noops on
    // this partial unique instead of stacking rival proposals.
    uniqueIndex("job_brief_revision_proposals_pending_unique")
      .on(table.jobId)
      .where(sql`${table.status} = 'pending'`),
    index("job_brief_revision_proposals_organization_id_idx").on(table.organizationId),
    index("job_brief_revision_proposals_job_id_idx").on(table.jobId),
    check(
      "job_brief_revision_proposals_status_check",
      sql`${table.status} IN ('pending', 'approved', 'dismissed', 'superseded')`,
    ),
  ],
);

/**
 * Per-job evaluation form: the two-lane ASPECT document (`jobEvaluationFormSchema`) — a `doc` (document screening) and an
 * `interview` (interview) lane, each an ordered array of typed aspects (choice/multi/text × required). A job-scoped
 * operational setting — never joined into any candidate-facing projection, never part of the posting. One row per
 * job, created lazily on the first aspect; an absent row reads as the empty form. No person-referencing columns
 * (`no_person_data`). Writes go ONLY through `packages/db/src/job-evaluation-forms.ts` (ADR-0101 registration).
 */
export const jobEvaluationForms = pgTable(
  "job_evaluation_forms",
  {
    /** One form per job — the job id IS the key. */
    jobId: uuid("job_id")
      .primaryKey()
      .references(() => jobs.id, { onDelete: "cascade" }),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    /** The `{doc, interview}` lane document — each lane's array order IS the display order, ≤ 10 per lane. */
    aspects: jsonb("aspects")
      .$type<JobEvaluationForm>()
      .notNull()
      .default(sql`'{"doc":[],"interview":[]}'::jsonb`),
    ...createdAtOnly,
  },
  (table) => [index("job_evaluation_forms_organization_id_idx").on(table.organizationId)],
);

/**
 * Evaluation request: requester → evaluator × candidate set × the request's seat (a job, or the agreed
 * terms) — the BizReach Assist mode request workflow.
 * MUTABLE, ERASABLE working state (the `candidate_evaluations` posture): every person axis is a real FK ON
 * DELETE CASCADE — the request dies with its requester or evaluator, an item with its candidate — no
 * append-only trigger, never capture. There is deliberately NO status column: status derives at read time from
 * `canceled_at` plus the items' current evaluation state (`resolveEvaluationRequestStatus`), honest regardless
 * of grading path. Writes go ONLY through `packages/db/src/evaluation-requests.ts` (ADR-0101 registration).
 */
export const evaluationRequests = pgTable(
  "evaluation_requests",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    /** The seat's job; null when the request is about an interview on the agreed terms (ADR-0229). */
    jobId: uuid("job_id").references(() => jobs.id, { onDelete: "cascade" }),
    /**
     * The seat's agreed terms — the request dies with the record, which
     * outlives its candidate: the candidate's erasure takes the
     * items and leaves the request, as on a job seat. Null on a job seat.
     */
    agreementId: uuid("agreement_id").references(() => agreements.id, { onDelete: "cascade" }),
    /**
     * The requesting staff member — the request dies with them. NULL for a
     * workflow-filed request (`origin = 'interview'`): nobody's name is
     * invented as the requester.
     */
    requesterPersonId: uuid("requester_person_id").references(() => persons.id, {
      onDelete: "cascade",
    }),
    /** The staff member asked to evaluate — likewise. */
    evaluatorPersonId: uuid("evaluator_person_id")
      .notNull()
      .references(() => persons.id, { onDelete: "cascade" }),
    /** How the request was filed: `manual` (a staff member) or `interview` (the post-interview workflow). */
    origin: text("origin").$type<EvaluationRequestOrigin>().notNull().default("manual"),
    /**
     * The interview a workflow-filed request is about; with the evaluator it
     * is the scan's idempotency key (partial unique below). SET NULL if the
     * slot goes — the request stands on its own.
     */
    interviewSlotId: uuid("interview_slot_id").references(() => interviewSlots.id, {
      onDelete: "set null",
    }),
    /** Stamped once by cancelEvaluationRequest; null while the request stands. */
    canceledAt: timestamp("canceled_at", { withTimezone: true }),
    /**
     * When the agent last re-pinned the evaluator about this still-open
     * request — null until the first reminder. The read-side fold of the
     * `notification_deliveries` ledger (the permanent per-send record):
     * stamped in the same transaction as the publish, so the two never
     * disagree.
     */
    lastRemindedAt: timestamp("last_reminded_at", { withTimezone: true }),
    /** How many reminders were sent — the engine's bounded-retries counter. */
    reminderCount: integer("reminder_count").notNull().default(0),
    ...timestamps,
  },
  (table) => [
    // Delete-path leading indexes (a persons / jobs FK column of a table that grows person × job): the two
    // person columns sit second in the keyset lists below, job_id nowhere.
    // The seat names exactly one thing — the `requisitions_seat_check` posture.
    check(
      "evaluation_requests_seat_check",
      sql`num_nonnulls(${table.jobId}, ${table.agreementId}) = 1`,
    ),
    index("evaluation_requests_evaluator_person_id_idx").on(table.evaluatorPersonId),
    index("evaluation_requests_requester_person_id_idx").on(table.requesterPersonId),
    index("evaluation_requests_job_id_idx").on(table.jobId),
    index("evaluation_requests_agreement_id_idx").on(table.agreementId),
    // The two ADR-0100 keyset lists: received (by evaluator) and sent (by
    // requester), both ordered (created_at, id) DESC within the organization.
    index("evaluation_requests_received_page_idx").on(
      table.organizationId,
      table.evaluatorPersonId,
      table.createdAt,
      table.id,
    ),
    index("evaluation_requests_sent_page_idx").on(
      table.organizationId,
      table.requesterPersonId,
      table.createdAt,
      table.id,
    ),
    // The post-interview scan files ONE request per (interview, interviewer);
    // a rescan hits this and writes nothing.
    uniqueIndex("evaluation_requests_interview_evaluator_unique")
      .on(table.interviewSlotId, table.evaluatorPersonId)
      .where(sql`${table.origin} = 'interview'`),
    check("evaluation_requests_origin_check", sql`${table.origin} IN ('manual', 'interview')`),
  ],
);

/**
 * One requested candidate of an `evaluation_requests` row — the (request, person)
 * pair the evaluator is being asked to grade, and THE home of that evaluation
 * (the request's seat × evaluator × candidate): the overall grade, the seat's
 * aspects as graded (a job's form, as text snapshots — the form's later edits
 * never reach a saved row; the agreed terms declare none), the comment, and
 * `evaluated_at` (first save). A request completes when every
 * item carries `evaluated_at`; the organization-level `candidate_evaluations`
 * row is a separate quick grade and never completes a request. Unique per
 * pair, and the item dies with either its request or the candidate.
 */
export const evaluationRequestItems = pgTable(
  "evaluation_request_items",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    requestId: uuid("request_id")
      .notNull()
      .references(() => evaluationRequests.id, { onDelete: "cascade" }),
    /** The candidate to evaluate — the item dies with them. */
    personId: uuid("person_id")
      .notNull()
      .references(() => persons.id, { onDelete: "cascade" }),
    /** The evaluator's overall grade (S/A/B), null while unanswered or cleared. */
    grade: text("grade").$type<EvaluationGrade>(),
    /** `[{ aspect, type, answer }]` — the aspects as ANSWERED, text snapshotted at save time; unanswered aspects have no entry. */
    aspectAnswers: jsonb("aspect_answers")
      .$type<EvaluationAspectAnswer[]>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    /** The evaluator's comment (≤ 300 chars, `EVALUATION_COMMENT_MAX_LENGTH`). */
    note: text("note").notNull().default(""),
    /** Stamped on the first save of this item's evaluation; re-saves keep it. The request's completion fact. */
    evaluatedAt: timestamp("evaluated_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    check("evaluation_request_items_grade_check", sql`${table.grade} IN ('S', 'A', 'B')`),
    unique("evaluation_request_items_request_id_person_id_unique").on(
      table.requestId,
      table.personId,
    ),
    // Delete-path leading index (a persons / jobs FK column of a table that grows person × job).
    index("evaluation_request_items_person_id_idx").on(table.personId),
    // The ADR-0100 keyed choke read `openEvaluationRequestsFor`: items by
    // (organization, person) — "is this person in an open request?".
    index("evaluation_request_items_organization_id_person_id_idx").on(
      table.organizationId,
      table.personId,
    ),
  ],
);

// ---------------------------------------------------------------------------
// Candidacy/requisition seam (ADR-0066/0089) — the candidacy contracts'
// first tables. `requisitions` and `candidacies` are MUTABLE current-state
// (the ADR-0066 posture: current-state tables + append-only capture, never
// event sourcing); `candidacy_transitions` is the append-only, PII-free
// funnel history (capture discipline: forbid_mutation trigger in the
// migration, tokens not FKs, organization FK ON DELETE no action).
// ---------------------------------------------------------------------------

/**
 * A seat lifecycle per job OR per agreement (ADR-0066 requisition contract):
 * one IMPLICIT `open` seat per job or per agreed terms, auto-ensured by
 * `ensureCandidacyCore` when the first record opens (ADR-0089, ADR-0229). The
 * seat points at exactly one of the two (`requisitions_seat_check`);
 * `UNIQUE(organization_id, job_id)` and the partial
 * `(organization_id, agreement_id)` unique are the two locks, and the explicit
 * lifecycle (`transitionRequisition`) moves `state` over the job seat's row.
 * The seat carries no headcount and no visibility — the canon defines neither.
 */
export const requisitions = pgTable(
  "requisitions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    /** The job the seat is for; NULL on an agreement seat. */
    jobId: uuid("job_id").references(() => jobs.id, { onDelete: "cascade" }),
    /** The agreed terms the seat is for (ADR-0229); NULL on a job seat. */
    agreementId: uuid("agreement_id").references(() => agreements.id, { onDelete: "cascade" }),
    state: text("state").$type<RequisitionState>().notNull().default("open"),
    ...timestamps,
  },
  (table) => [
    check("requisitions_seat_check", sql`num_nonnulls(${table.jobId}, ${table.agreementId}) = 1`),
    // Implicit-seat lock and organization-leading index: one requisition per job.
    unique("requisitions_organization_id_job_id_unique").on(table.organizationId, table.jobId),
    // The agreement seat's lock: one requisition per agreement (the partial
    // unique also leads the `agreement_id` FK's index).
    uniqueIndex("requisitions_organization_id_agreement_id_unique")
      .on(table.organizationId, table.agreementId)
      .where(sql`${table.agreementId} IS NOT NULL`),
    index("requisitions_agreement_id_idx").on(table.agreementId),
  ],
);

/**
 * Openings lost from the activity and job counts on erasure (ADR-0092).
 * The seat's creation time is the start of these counts. Each recent opening
 * contributes one deadline, sorted without any link to the original record.
 */
export const erasedSelectionCounts = pgTable(
  "erased_selection_counts",
  {
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    requisitionId: uuid("requisition_id")
      .notNull()
      .references(() => requisitions.id, { onDelete: "cascade" }),
    activityCount: integer("activity_count").notNull(),
    funnelCount: integer("funnel_count").notNull(),
    deadlines: timestamp("deadlines", { withTimezone: true }).array().notNull(),
    ...createdAtOnly,
  },
  (table) => [
    primaryKey({ columns: [table.organizationId, table.requisitionId] }),
    index("erased_selection_counts_expiry_idx")
      .on(sql`(${table.deadlines}[1])`)
      .where(sql`${table.deadlines}[1] is not null`),
  ],
);

/**
 * One person's pursuit of one seat (ADR-0066 candidacy contract) — MUTABLE
 * current-state written ONLY by the `ensureCandidacyCore`/`transitionCandidacy` choke
 * points. Carries no PII itself; `person_id` is a real FK ON DELETE CASCADE
 * so the candidacy joins the person-erasure sweep (its append-only history in
 * `candidacy_transitions` survives, as capture must).
 */
export const candidacies = pgTable(
  "candidacies",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    requisitionId: uuid("requisition_id")
      .notNull()
      .references(() => requisitions.id, { onDelete: "cascade" }),
    personId: uuid("person_id")
      .notNull()
      .references(() => persons.id, { onDelete: "cascade" }),
    state: text("state").$type<CandidacyState>().notNull(),
    /** Pins the `profile_versions` row current at application time; NULL when none exists. */
    profileVersion: integer("profile_version"),
    appliedAt: timestamp("applied_at", { withTimezone: true }).notNull(),
    stateChangedAt: timestamp("state_changed_at", { withTimezone: true }).notNull(),
    ...timestamps,
  },
  (table) => [
    // At most ONE live candidacy per person×seat (ADR-0066): terminals allow
    // a fresh one — a regression is a terminal plus a new candidacy. Keep the
    // state list in sync with ACTIVE_CANDIDACY_STATES (@matchwire/schema).
    uniqueIndex("candidacies_active_unique")
      .on(table.organizationId, table.requisitionId, table.personId)
      .where(
        sql`${table.state} IN ('applied', 'screening_passed', 'interviewing', 'offered', 'accepted')`,
      ),
    index("candidacies_organization_id_idx").on(table.organizationId),
    index("candidacies_person_id_idx").on(table.personId),
  ],
);

/**
 * Append-only funnel history — one row per candidacy state transition.
 * Funnel events must be captured when they happen because they cannot be
 * reconstructed later. `candidacy_id` is a deliberately FK-less
 * opaque ref: history must survive candidacy erasure. Row shape = the locked
 * `candidacyTransitionEventSchema` (from ≠ to enforced at the write seam)
 * plus the capture axes (`subject_token`, `job_id`).
 */
export const candidacyTransitions = pgTable(
  "candidacy_transitions",
  {
    ...orgCaptureColumns,
    // Monthly RANGE(occurred_at) partitioned parent (ADR-0114): the
    // partition key must be part of the PK,
    // so `id` alone is no longer the DB-enforced unique (uuid keeps it unique
    // in practice; inbound FKs on `id` are zero, verified before conversion).
    // The partitioning itself is physical DDL drizzle cannot express — it
    // lives in the migration.
    id: uuid("id").defaultRandom().notNull(),
    /** Opaque ref, NO FK — the funnel history outlives the candidacy row. */
    candidacyId: uuid("candidacy_id").notNull(),
    subjectToken: uuid("subject_token").notNull(),
    /** The seat's job (opaque ref); null when the record sits on the agreed terms (ADR-0229). */
    jobId: uuid("job_id"),
    /** The seat's agreed terms (opaque ref, the `interview_confirmations` posture); null on a job seat. */
    agreementId: uuid("agreement_id"),
    fromState: text("from_state").$type<CandidacyState>().notNull(),
    toState: text("to_state").$type<CandidacyState>().notNull(),
    /** Opaque `subject_token` of the actor who drove the transition, if any. */
    actorToken: uuid("actor_token"),
  },
  (table) => [
    primaryKey({ columns: [table.id, table.occurredAt] }),
    // The seat names exactly one thing — the `requisitions_seat_check` posture on
    // capture; the partitioned parent's DDL recurses to every child (0146), so
    // the expression names its columns bare — a table-qualified column would
    // not resolve inside a child.
    check("candidacy_transitions_seat_check", sql`num_nonnulls("job_id", "agreement_id") = 1`),
    index("candidacy_transitions_candidacy_id_idx").on(table.candidacyId),
    index("candidacy_transitions_organization_id_idx").on(table.organizationId),
    // The reads that look a person's transitions up by their token (the
    // history tab's withdrawal arm, the person's own report, the engagement
    // room's timeline, disclosure reach) scan every monthly partition on this
    // column; declared on the parent, the index cascades to each child
    // (ADR-0114).
    index("candidacy_transitions_subject_token_idx").on(table.subjectToken),
  ],
);

/**
 * Interview scheduling state per candidacy — the ONE parent: the selection
 * record the employer's first proposal on the mutual pair opened (ADR-0089).
 * Employer-proposed slots plus at most ONE UNDECIDED confirmed slot per
 * candidacy — past confirmed slots with a recorded employer verdict remain
 * as the interviews' record (the partial unique). MUTABLE, ERASABLE
 * operational state — deliberately NOT capture (no `forbid_mutation`
 * trigger): scheduling is coordination, not fact-of-record; the funnel facts
 * live in `candidacy_transitions`. The candidacy FK CASCADEs, so slots ride
 * the person's erasure through it.
 * Written ONLY by the registry's two owners: the `interview-slots.ts` choke
 * points (propose / confirm / cancel / repropose) and `candidacies.ts` (the
 * `passed` verdict stamp).
 */
export const interviewSlots = pgTable(
  "interview_slots",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    candidacyId: uuid("candidacy_id")
      .notNull()
      .references(() => candidacies.id, { onDelete: "cascade" }),
    startsAt: timestamp("starts_at", { withTimezone: true }).notNull(),
    endsAt: timestamp("ends_at", { withTimezone: true }),
    status: text("status").$type<InterviewSlotStatus>().notNull().default("proposed"),
    // The candidate's latest response is a mutable attribute, never a status:
    // null means unresponded, latest wins, and only
    // `respondToInterviewSlot` writes it. An explicit 'declined' refuses
    // `confirmInterviewSlot` (the minimal mutuality gate).
    candidateResponse: text("candidate_response").$type<InterviewSlotResponse>(),
    respondedAt: timestamp("responded_at", { withTimezone: true }),
    // Who confirmed the slot: the decision log actor axis, written by `confirmInterviewSlot` when its caller
    // states an actor (the web confirm action passes the session person; MCP confirm passes nothing = NULL — a
    // credential is not always a person). Nullable + SET NULL on erasure (the
    // `thread_workstates.assignee_person_id` posture): NULL rows simply never appear on the record surface — no
    // invented names.
    confirmedByPersonId: uuid("confirmed_by_person_id").references(() => persons.id, {
      onDelete: "set null",
    }),
    // When the one-shot confirmation happened: the record surface's immutable
    // `decided_at` key. `updated_at` cannot serve because a later candidate
    // response also updates the row and would silently move the decision time.
    confirmedAt: timestamp("confirmed_at", { withTimezone: true }),
    // Which staff person cancelled: the `confirmed_by_person_id` mirror, written by `reproposeInterviewSlots`
    // (the recorded reproposal of proposed slots) and by `cancelInterviewSlot` when a CONFIRMED interview is
    // cancelled with a stated actor (the web hands pass the session person; MCP passes nothing = NULL — a
    // credential is not always a person). A proposed slot's plain withdrawal and the expiry sweep write
    // nothing. The decision-log read tells the two recorded shapes apart structurally by `confirmed_at`
    // (NULL = reproposal, NOT NULL = a confirmed interview's cancellation). SET NULL on the staff person's
    // erasure — a NULL actor row simply never renders a name (no invented names).
    cancelledByPersonId: uuid("cancelled_by_person_id").references(() => persons.id, {
      onDelete: "set null",
    }),
    // When the cancellation was recorded: the repropose's shared single instant (one verb call creates one
    // `cancelled_at` across every slot it cancels — the decision log group key) and the confirmed interview's
    // cancellation instant (its decision-log `decided_at`, the notification's `occurredAt` and the calendar
    // CANCEL's DTSTAMP). Immutable once written: no transition leaves `cancelled`, and responses refuse
    // cancelled slots.
    cancelledAt: timestamp("cancelled_at", { withTimezone: true }),
    // Which SIDE cancelled a confirmed interview (product canon §3 8: recorded with who and when). The side,
    // not the person, so the fact survives `cancelled_by_person_id`'s SET NULL and the candidate's own
    // cancellation, which names no staff person. Written by `cancelInterviewSlot` for a confirmed slot and
    // by `reproposeInterviewSlots` (always 'employer'); a proposed slot's plain withdrawal and the sweep leave
    // it NULL. Mirrors `interviewSlotCancelledBySchema`.
    cancelledBy: text("cancelled_by").$type<InterviewSlotCancelledBy>(),
    // The candidate's own words about the times that suit them, written by `respondToInterviewSlot` beside
    // a `declined` response only (`interviewSlotAvailabilityNoteSchema` is the boundary: trimmed, empty =
    // NULL). Material for the company's next proposal, never a reason; the person's text, so it dies with
    // the slot's CASCADE on erasure.
    candidateAvailabilityNote: text("candidate_availability_note"),
    // When the note above became registered availability: stamped by
    // `markAvailabilityNoteRegistered` in the one transaction that also levels the
    // converted intervals into `availability_slots`, so the candidate's "registered"
    // sentence never stands without rows nor rows without it. NULL = no note, or the
    // words could not be read (nothing registered; the words still reach the company).
    // The NULL check is what makes the conversion once per slot, structurally.
    candidateAvailabilityRegisteredAt: timestamp("candidate_availability_registered_at", {
      withTimezone: true,
    }),
    // The post-interview result pair, anchored on THIS slot (= this one
    // interview's result — slot-anchored so a future rounds redesign extends to
    // N pairs without new vocabulary). Both are mutable operational attributes
    // (the `candidate_response` posture), never statuses and never capture; the
    // funnel truth stays `candidacy_transitions` (negative verdicts compose the
    // terminal transition in the same transaction — no second truth).
    // Candidate side: written only by `recordCandidateInterviewVerdict`.
    candidateVerdict: text("candidate_verdict").$type<InterviewSlotCandidateVerdict>(),
    candidateVerdictAt: timestamp("candidate_verdict_at", { withTimezone: true }),
    // Employer side: written by `recordInterviewVerdict`, plus ONE audited
    // second writer — `transitionCandidacy`'s offered/accepted entry stamps
    // `passed` on the unverdicted completed slot so the pair reading always
    // closes on the slot row (see CHOKE_WRITE_PROTECTION).
    employerVerdict: text("employer_verdict").$type<InterviewSlotEmployerVerdict>(),
    employerVerdictAt: timestamp("employer_verdict_at", { withTimezone: true }),
    // The debrief re-ask fold: the read-side fold of the
    // `notification_deliveries` ledger for `interview_debrief_reminder` —
    // how many times this slot's still-unanswered candidate verdict has been
    // re-asked, and when the last re-ask went out. Stamped only by
    // `stampInterviewDebriefReminder`, in the SAME transaction as the
    // publish, so ledger and fold never disagree (the
    // `evaluation_requests.reminder_count` posture). Slot-side by
    // design: the unanswered fact (`candidate_verdict IS NULL`) is a slot
    // column, and a next interview's new slot starts its own count at zero.
    debriefReminderCount: integer("debrief_reminder_count").notNull().default(0),
    debriefLastRemindedAt: timestamp("debrief_last_reminded_at", { withTimezone: true }),
    // The employer's day-of contact for THIS interview (ADR-0217): stated at
    // proposal, frozen with the slot (a different contact is a new
    // proposal), NULL = not stated. One `JobContact` document — the
    // posting's own shape and ceilings, guarded by the same Zod at the two
    // propose choke points (the `jobs.posting` jsonb posture, no CHECK).
    // Nothing is copied from the posting: every face resolves
    // `contact ?? posting.contact` through `resolveInterviewDayOfContact`.
    contact: jsonb("contact").$type<JobContact>(),
    ...timestamps,
  },
  (table) => [
    // At most ONE UNDECIDED confirmed slot per candidacy — the concurrency
    // backstop of `confirmInterviewSlot`'s in-transaction conflict check. The
    // release gate is the RESULT RECORDING, not time: a future confirmed slot
    // is always undecided (the verdict verbs refuse before `isInterviewDone`),
    // so this implies at most one future confirmed slot AND that the previous
    // interview's verdict must be recorded before the next slot confirms. A
    // literal time predicate (`starts_at > now()`) is not IMMUTABLE and cannot
    // back a partial unique (ADR-0122).
    uniqueIndex("interview_slots_confirmed_unique")
      .on(table.organizationId, table.candidacyId)
      .where(sql`${table.status} = 'confirmed' AND ${table.employerVerdict} IS NULL`),
    index("interview_slots_candidacy_id_idx").on(table.candidacyId),
    index("interview_slots_organization_id_idx").on(table.organizationId),
    // Mirrors `proposeInterviewSlot`'s typed refusal: an interval never ends
    // at-or-before its start.
    check(
      "interview_slots_date_order_check",
      sql`${table.endsAt} IS NULL OR ${table.startsAt} < ${table.endsAt}`,
    ),
    // Mirrors `interviewSlotResponseSchema`: the two response verbs
    // or null, nothing else reaches the column.
    check(
      "interview_slots_candidate_response_check",
      sql`${table.candidateResponse} IS NULL OR ${table.candidateResponse} IN ('accepted', 'declined')`,
    ),
    // Mirror `interviewSlotCandidateVerdictSchema` / `interviewSlotEmployerVerdictSchema`.
    check(
      "interview_slots_candidate_verdict_check",
      sql`${table.candidateVerdict} IS NULL OR ${table.candidateVerdict} IN ('continue', 'withdraw')`,
    ),
    check(
      "interview_slots_employer_verdict_check",
      sql`${table.employerVerdict} IS NULL OR ${table.employerVerdict} IN ('passed', 'declined')`,
    ),
    // Mirrors `interviewSlotStatusSchema`: the partial uniques above key on the
    // literal 'confirmed', so the stored vocabulary is locked here as well.
    check(
      "interview_slots_status_check",
      sql`${table.status} IN ('proposed', 'confirmed', 'cancelled')`,
    ),
    // Mirrors `interviewSlotCancelledBySchema`: the two sides or null.
    check(
      "interview_slots_cancelled_by_check",
      sql`${table.cancelledBy} IS NULL OR ${table.cancelledBy} IN ('candidate', 'employer')`,
    ),
  ],
);

/**
 * Append-only capture of a candidacy's interview reaching `confirmed` for
 * the first time — the fact "this pair agreed to meet" must survive the
 * erasable operational rows (`candidacies`/`interview_slots` CASCADE with the
 * person; a month's count must not shrink retroactively). One row per
 * candidacy for its lifetime: `UNIQUE(organization_id, candidacy_ref)` makes
 * recording idempotent, so cancel → re-confirm on the same record appends
 * nothing. `candidacy_ref` is a deliberately FK-less opaque ref (the
 * `candidacy_transitions.candidacy_id` posture) — erasure must not cascade
 * into the ledger. Written ONLY inside `confirmInterviewSlot`'s transaction
 * (capture and product fact move together). The core reads it for the employer
 * report and the job funnel only: the first confirmation reaches
 * `interviewing`. It keeps no usage count over it (counts for billing and
 * usage are the EE module's, ADR-0037); in EE, billing and the usage tab read
 * it as the consumption before the instant its own env setting names and as
 * the denominator of the integrity scan's mutual-to-confirmation ratio. No
 * column names a person: the candidate's pseudonymous token was written here
 * and never read, and the row is the confirmation rather than the candidate
 * (product canon §3-8), so the ledger carries no person reference at all.
 */
export const interviewConfirmations = pgTable(
  "interview_confirmations",
  {
    ...orgCaptureColumns,
    /** The seat's job; NULL when the confirmed slot sits on an agreement seat (ADR-0229). */
    jobId: uuid("job_id"),
    /** Opaque ref to the seat's agreed terms, NO FK (the `candidacy_ref` posture); NULL on a job seat. */
    agreementId: uuid("agreement_id"),
    /** Opaque ref to the candidacy the confirmed slot hangs off, NO FK — the ledger outlives the record. */
    candidacyRef: uuid("candidacy_ref").notNull(),
  },
  (table) => [
    check(
      "interview_confirmations_seat_check",
      sql`num_nonnulls(${table.jobId}, ${table.agreementId}) = 1`,
    ),
    // One lifetime confirmation per candidacy — the idempotency key
    // `onConflictDoNothing` targets.
    uniqueIndex("interview_confirmations_candidacy_ref_unique").on(
      table.organizationId,
      table.candidacyRef,
    ),
    // The month-window usage read: equality on the organization, range on
    // occurred_at.
    index("interview_confirmations_organization_id_occurred_at_idx").on(
      table.organizationId,
      table.occurredAt,
    ),
  ],
);

/**
 * The candidate's available times use real date-time availability slots. Organization-wide (one list per person,
 * shared across every job/company), person-OWNED and erasable — deliberately NOT capture (no `forbid_mutation`
 * trigger; rows are only ever added and hard-DELETEd, so no `updated_at`). Contents are NEVER disclosed to the
 * counterpart: they are only the candidate side's response and filtering material. Written by the
 * `availability-slots.ts` choke point (ADR-0101); `person_id` CASCADEs so the slots join the person-erasure
 * sweep. The weekday×time recurring-pattern design is abolished — every row is a real instant interval.
 */
export const availabilitySlots = pgTable(
  "availability_slots",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    personId: uuid("person_id")
      .notNull()
      .references(() => persons.id, { onDelete: "cascade" }),
    startsAt: timestamp("starts_at", { withTimezone: true }).notNull(),
    endsAt: timestamp("ends_at", { withTimezone: true }).notNull(),
    /** Who entered the slot: the person by hand, their written time bands (`note`), or their connected agent. */
    source: text("source").$type<AvailabilitySlotSource>().notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    // Serves the choke point's person-scoped future list and the copy-week
    // window scan.
    index("availability_slots_person_starts_at_idx").on(table.personId, table.startsAt),
    check("availability_slots_date_order_check", sql`${table.startsAt} < ${table.endsAt}`),
    // Mirrors `availabilitySlotSourceSchema`.
    check("availability_slots_source_check", sql`${table.source} IN ('manual', 'note', 'agent')`),
  ],
);

/**
 * A candidate can delegate slot answers to the coordinator. Keep one setting per person
 * and verb. A connected agent acts through its own authorization (ADR-0109).
 */
export const candidateStandingDelegations = pgTable(
  "candidate_standing_delegations",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    personId: uuid("person_id")
      .notNull()
      .references(() => persons.id, { onDelete: "cascade" }),
    /**
     * The delegation verb (`delegationVerbSchema` at the choke point; text column, never a PG enum).
     * `slots` is the one live value; the coordinator is the implied holder of every row.
     * Rows of retired values can exist, so the column stays (ADR-0109).
     */
    verb: text("verb").$type<DelegationVerb>().notNull(),
    /** Set once on revocation; an active delegation has NULL here. */
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
  },
  (table) => [
    // ONE active delegation per (person, verb) — grant idempotency is
    // race-safe on this partial unique, revocation flips it free.
    uniqueIndex("candidate_standing_delegations_active_unique")
      .on(table.personId, table.verb)
      .where(sql`${table.revokedAt} IS NULL`),
  ],
);

/**
 * The coordinator can answer a slot without a tap from the candidate, so the answer must
 * fail if the same transaction cannot record who acted. Keep identifying details out of
 * the receipt. The slot records the actual answer (ADR-0109).
 */
export const delegationConsumptions = pgTable(
  "delegation_consumptions",
  {
    ...orgCaptureColumns,
    /**
     * The consumed `candidate_standing_delegations.id` — plain uuid, no FK (capture outlives erasure).
     * It says which row of the setting allowed the answer, so the column stays (ADR-0109).
     */
    delegationId: uuid("delegation_id").notNull(),
    personToken: uuid("person_token").notNull(),
    /** The job for the proposed interview, or NULL for agreed terms (ADR-0229). */
    jobId: uuid("job_id"),
    /** The agreement for this interview, or NULL for a job. Keep the reference after erasure. */
    agreementId: uuid("agreement_id"),
    /** The write surface the delegation admitted, verbatim (the coordinator's tool name; not a vocabulary column). */
    toolName: text("tool_name").notNull(),
  },
  (table) => [
    check(
      "delegation_consumptions_seat_check",
      sql`num_nonnulls(${table.jobId}, ${table.agreementId}) = 1`,
    ),
    // The leading column of the pair index also covers the organization foreign key.
    index("delegation_consumptions_organization_person_job_idx").on(
      table.organizationId,
      table.personToken,
      table.jobId,
    ),
    // The patrol digest's person-axis keyset read: one person's
    // consumptions in (occurred_at, id) order.
    index("delegation_consumptions_person_token_occurred_at_id_idx").on(
      table.personToken,
      table.occurredAt,
      table.id,
    ),
  ],
);

/**
 * The candidate's PRIVATE conditions, ONE ROW PER CONDITION (legal line: ADR-0093
 * assumption 8; compile lane: ADR-0167): screening preferences the person writes for their own agent. Each
 * row is classified once at save time into the closed vocabulary (`auto`/`protected`/`unsupported`/
 * `subjective`/`ambiguous`); an `auto` row carries the compiled deterministic rule, and execution afterwards
 * is deterministic only — no LLM at scan/execute/scout time. Deliberately a separate table OUTSIDE
 * `persons.resume` so it can never ride a company-facing projection — the counterpart never learns the
 * text, its existence, or any rule derived from it. A MUTABLE, ERASABLE preference: `person_id` CASCADEs,
 * at most `PRIVATE_CONDITION_ROWS_MAX` rows per person, written ONLY by the `private-conditions.ts` choke
 * point (ADR-0101).
 */
export const candidatePrivateConditions = pgTable(
  "candidate_private_conditions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    personId: uuid("person_id")
      .notNull()
      .references(() => persons.id, { onDelete: "cascade" }),
    /** The condition exactly as the person wrote it — bounded by `privateConditionTextSchema` at the choke point. */
    text: text("text").notNull(),
    /** Stable display order within the person's list (append order; not renumbered on delete). */
    position: integer("position").notNull(),
    // Mirrors `privateConditionClassificationSchema`.
    classification: text("classification").$type<PrivateConditionClassification>().notNull(),
    /**
     * Meaningful on `auto` rows only: OFF pauses the rule (kept, not executed). A person-added row starts
     * `true`; a future promotion sweep that reclassifies a row to `auto` MUST set it `false` (nothing turns
     * itself on without the person — ADR-0093 assumption 8).
     */
    enabled: boolean("enabled").notNull(),
    /** The compiled deterministic rule — present exactly when `classification = 'auto'`. Mirrors `privateConditionRuleSchema`. */
    rule: jsonb("rule").$type<PrivateConditionRule>(),
    ...timestamps,
  },
  (table) => [
    index("candidate_private_conditions_person_id_idx").on(table.personId),
    check(
      "candidate_private_conditions_classification_check",
      sql`${table.classification} IN ('auto', 'protected', 'unsupported', 'subjective', 'ambiguous')`,
    ),
    check("candidate_private_conditions_text_length_check", sql`char_length(${table.text}) <= 256`),
    check(
      "candidate_private_conditions_rule_auto_check",
      sql`(${table.classification} = 'auto') = (${table.rule} IS NOT NULL)`,
    ),
  ],
);

/**
 * Compile residues (ADR-0167): the fragments the save-time classifier could NOT faithfully compile
 * (`kind` = the non-`auto` classification), logged so the promotion pipeline can see which concepts people
 * actually ask for (`concept_tags` frequency). Person-owned raw material — `person_id` CASCADEs; the
 * counterpart never sees it. Append-only via upsert-ignore: `digest` (sha256 hex over the fragment,
 * `assessment-digest` family) dedupes the same fragment per person. Written ONLY by the
 * `private-conditions.ts` choke point (ADR-0101).
 */
export const conditionCompileResidues = pgTable(
  "condition_compile_residues",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    personId: uuid("person_id")
      .notNull()
      .references(() => persons.id, { onDelete: "cascade" }),
    /** The original condition fragment as written (same ceiling as the row text). */
    fragment: text("fragment").notNull(),
    // Mirrors `privateConditionResidueKindSchema` (the classifications minus `auto`).
    kind: text("kind").$type<PrivateConditionResidueKind>().notNull(),
    /** Concept tags from the same classification call — the aggregation key of the promotion pipeline. */
    conceptTags: jsonb("concept_tags").$type<string[]>().notNull(),
    /** sha256 hex over the fragment — the per-person dedupe key. */
    digest: text("digest").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    unique("condition_compile_residues_person_digest_unique").on(table.personId, table.digest),
    check(
      "condition_compile_residues_kind_check",
      sql`${table.kind} IN ('protected', 'unsupported', 'subjective', 'ambiguous')`,
    ),
    check(
      "condition_compile_residues_fragment_length_check",
      sql`char_length(${table.fragment}) <= 256`,
    ),
    check("condition_compile_residues_digest_check", sql`${table.digest} ~ '^[0-9a-f]{64}$'`),
  ],
);

/**
 * An active refusal bound to a company blocks matching both ways and the candidate's
 * own expression of interest. A name alone blocks nothing until a certain match.
 * Preserve the candidate's words across renames and bind by ID so a rename cannot lift
 * a refusal. Never expose refusals to employers, even through counts. An agent can add
 * one. Only the person can revoke it because that widens exposure. Re-adding creates a
 * new record (ADR-0137).
 */
export const candidateRefusals = pgTable(
  "candidate_refusals",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    personId: uuid("person_id")
      .notNull()
      .references(() => persons.id, { onDelete: "cascade" }),
    /**
     * The registered org the row is bound to (`organizations.id`), or NULL
     * for a name-only row (no registration certainly matched the person's
     * words at add time — such a row blocks nothing until it binds).
     */
    refusedOrgId: uuid("refused_org_id").references(() => organizations.id, {
      onDelete: "cascade",
    }),
    /**
     * Keep the spelling the candidate saw or typed so a later company rename cannot
     * silently change their record.
     */
    companyName: text("company_name").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    /** Set once on revocation; an active refusal has NULL here. */
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
  },
  (table) => [
    // ONE active refusal per (person, refused org) — add idempotency is
    // race-safe on this partial unique, revocation flips it free. NULL org
    // rows never enter it (Postgres partial-unique NULL semantics); the
    // name-key backstop below covers them.
    uniqueIndex("candidate_refusals_active_unique")
      .on(table.personId, table.refusedOrgId)
      .where(sql`${table.revokedAt} IS NULL`),
    // Name-only backstop: one active name-only row per spelling
    // identity (`mw_company_name_key` — legal form kept, so 株式会社X (a stock company) and
    // 有限会社X (a limited company) stay distinct). The certain-match folding is the single
    // writer's contract (`candidate-refusals.ts`); this index only stops a
    // same-spelling double insert racing past it.
    uniqueIndex("candidate_refusals_name_only_active_unique")
      .on(table.personId, sql`mw_company_name_key(${table.companyName})`)
      .where(sql`${table.refusedOrgId} IS NULL AND ${table.revokedAt} IS NULL`),
    // The late-match probe: an organization's registration or
    // rename sweeps EVERY person's active name-only rows whose spelling core
    // equals the new (or old) official name's — the same core fold
    // `organizations_name_core_idx` serves in the other direction.
    index("candidate_refusals_name_only_core_idx")
      .on(sql`mw_company_name_core(${table.companyName})`)
      .where(sql`${table.refusedOrgId} IS NULL AND ${table.revokedAt} IS NULL`),
  ],
);

/**
 * The person's rejection of a suggested company (ADR-0203 decision 3's
 * less-than-certain remainder): the (person, organization) pair the person declined to bind a name-only
 * refusal row to. The posture shared with `suggestion_dismissals` and `frame_consultation_dismissals`: only
 * the person's answer lands (the suggestions themselves are derived at read time from the person's name-only
 * rows — near registrations, same core with the legal form free to differ, or a lexical containment — and
 * never stored); a MUTABLE, ERASABLE preference, deliberately NOT capture (no append-only trigger); dying
 * with its person (`person_id` CASCADEs). What is this table's own: the key is the PAIR
 * (person, dismissed_org_id) under a unique index, so there is ONE row per pair and the dismiss verb is
 * idempotent (ON CONFLICT DO NOTHING) — keyed on the pair rather than the refusal row because
 * the rejection of that company outlives a revoked-and-re-added row, a second spelling, and a rename. The reader is the
 * pair's existence, never a fold or a period: consulted at two moments — the suggestion derivation skips the
 * org, and the late certain match leaves a row name-only rather than bind the pair the person
 * declined; the person's OWN add (a pick, a typed name's unique certain match) never consults it, and neither
 * does the explicit confirmation. `dismissed_at` is an audit stamp with no reader: under the pair unique it is the
 * time of the first rejection and a re-answer never advances it; the writer leaves it to the database clock
 * unless a test injects `now` (the siblings default to the JS clock because their readers compare against
 * the same JS `now`; with no reader here, the column sits on the database clock). The column is
 * `dismissed_org_id`, never `organization_id`: a person-owned table carries no organization axis (the
 * tenancy ruling). Written ONLY by the `candidate-refusals.ts` choke module (ADR-0137 registry).
 */
export const candidateRefusalSuggestionDismissals = pgTable(
  "candidate_refusal_suggestion_dismissals",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    personId: uuid("person_id")
      .notNull()
      .references(() => persons.id, { onDelete: "cascade" }),
    /** The registered org the person declined to bind to (`organizations.id`); the record dies with the org. */
    dismissedOrgId: uuid("dismissed_org_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    dismissedAt: timestamp("dismissed_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    // ONE record per pair — the dismiss verb is idempotent on it (ON
    // CONFLICT DO NOTHING), and the derivation's exclusion reads it by person.
    uniqueIndex("candidate_refusal_suggestion_dismissals_pair_unique").on(
      table.personId,
      table.dismissedOrgId,
    ),
  ],
);

/**
 * Reasoned employer declines — the org-internal suppression records behind the three reasons for declining (ADR-0137). One row
 * per registration: the reason `kind` (closed 3-kind vocabulary from `@matchwire/schema`), optional free-text
 * `note` (mandatory for `company_unfit` at the choke), the deciding staff person, and — for `timing_not_now`
 * only — the chosen `resume_at` date evaluated at serve time (waiting is DB state, ADR-0080; the timestamp
 * predicate cannot live in the partial unique, which must stay IMMUTABLE). A row suppresses while
 * `released_at IS NULL AND lapsed_at IS NULL`: an explicit release stamps `released_at`/`released_by`, a
 * write-time projection change stamps `lapsed_at`/`lapse_cause` (`requirements_unmet` only), and a later
 * decline is a NEW row after the choke releases the old one (supersede). MUTABLE, ERASABLE, org-owned — never
 * capture (`candidacy_transitions` is append-only, FK-less and free-text-averse by design; a suppression
 * needs a releasable row). The reason NEVER crosses to the candidate side: no candidate-facing wire field, no
 * MCP contract, no notification (ADR-0084 extended). Written ONLY by the `match-declines.ts` choke module.
 */
export const matchDeclines = pgTable(
  "match_declines",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    personId: uuid("person_id")
      .notNull()
      .references(() => persons.id, { onDelete: "cascade" }),
    /** The job the decline happened on (`company_unfit` still records its origin seat); null on the agreed terms (ADR-0229). */
    jobId: uuid("job_id").references(() => jobs.id, { onDelete: "cascade" }),
    /**
     * The agreed terms the decline happened on — a RECORD of the reasoned
     * decline, which never suppresses a match: the
     * eligibility readers key on jobs and never see it (ADR-0137). Dies with
     * the record; null on a job seat.
     */
    agreementId: uuid("agreement_id").references(() => agreements.id, { onDelete: "cascade" }),
    /** `MatchDeclineKind` — validated at the choke point, stored as text. */
    kind: text("kind").notNull(),
    /** Free-text rationale (≤500 at the choke) — org-internal, never candidate-visible. */
    note: text("note"),
    /** The deciding staff person; survives that person's erasure as NULL. */
    decidedBy: uuid("decided_by").references(() => persons.id, { onDelete: "set null" }),
    /** `timing_not_now` only: suppress until this instant (serve-time predicate `now() < resume_at`). */
    resumeAt: timestamp("resume_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    /** Set once on explicit release; a suppressing row has NULL here. */
    releasedAt: timestamp("released_at", { withTimezone: true }),
    /** The releasing staff person; survives that person's erasure as NULL. */
    releasedBy: uuid("released_by").references(() => persons.id, { onDelete: "set null" }),
    /** Set once when the write-time projection comparison lapses the row (`requirements_unmet`). */
    lapsedAt: timestamp("lapsed_at", { withTimezone: true }),
    /** `MatchDeclineLapseCause` — which side's matching-relevant content changed. */
    lapseCause: text("lapse_cause"),
  },
  (table) => [
    // ONE suppressing decline per (org, person, job) — supersede releases the
    // old row in the same transaction before the new insert. `resume_at` stays
    // OUT of the predicate (a timestamp predicate is not IMMUTABLE,
    // ADR-0122); timing lapse is judged by the serve predicate instead.
    uniqueIndex("match_declines_active_unique")
      .on(table.organizationId, table.personId, table.jobId)
      .where(sql`${table.releasedAt} IS NULL AND ${table.lapsedAt} IS NULL`),
    // The agreed-terms seat's pair of the lock above (a NULL job_id collides
    // with nothing in a unique index): one active reasoned decline per
    // (org, person, agreement).
    uniqueIndex("match_declines_agreement_active_unique")
      .on(table.organizationId, table.personId, table.agreementId)
      .where(
        sql`${table.agreementId} IS NOT NULL AND ${table.releasedAt} IS NULL AND ${table.lapsedAt} IS NULL`,
      ),
    // The seat names exactly one thing — the `requisitions_seat_check` posture.
    check("match_declines_seat_check", sql`num_nonnulls(${table.jobId}, ${table.agreementId}) = 1`),
    index("match_declines_person_id_idx").on(table.personId),
    index("match_declines_job_id_idx").on(table.jobId),
    index("match_declines_agreement_id_idx").on(table.agreementId),
  ],
);

/**
 * Candidacy decision records — the append-only ledger of what a staff decision RECORDED: the
 * stage's aspect answers as text snapshots (same jsonb shape as
 * `evaluation_request_items.aspect_answers`) plus the two notes — deciding factor (`deciding_note`) and questions to clarify in the interview
 * (`handoff_note`, the read seam the interview evaluation surface opens with). One decision writes at most ONE
 * row, inside the deciding verb's own transaction, and an all-blank record writes none — "recorded" and
 * "didn't" never blur, and the decision's own fact stays in `candidacy_transitions` (or the slot verdict).
 * Append-only by CHOKE discipline — the DB layer carries NO `forbid_mutation` trigger, because `person_id`
 * and `organization_id` CASCADE must run (the ledger dies with its person and its organization), so the two
 * deciding chokes are the only writers and neither updates nor deletes: a re-decision after a decline release
 * appends a NEW row, and readers take the latest. `stage` stays a
 * text column validated by Zod at the choke (ADR-0091 posture). Org-internal, never candidate-visible; the
 * candidate axis is a real FK ON DELETE CASCADE — the ledger dies with its person. Two stages share the home:
 * `doc` rows ride `transitionCandidacy`, `interview` rows ride `recordInterviewVerdict`
 * (deciding factor only: aspect answers stay in the evaluation items, handoff stays NULL).
 */
export const candidacyDecisionRecords = pgTable(
  "candidacy_decision_records",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    /** The candidacy decided on — the record dies with it. */
    candidacyId: uuid("candidacy_id")
      .notNull()
      .references(() => candidacies.id, { onDelete: "cascade" }),
    /** The job the decision happened on — half of the handoff read key (job, person); null on the agreed terms (ADR-0229). */
    jobId: uuid("job_id").references(() => jobs.id, { onDelete: "cascade" }),
    /** The agreed terms the decision happened on — the record dies with them; null on a job seat. The handoff read is job-keyed, so these rows are read by candidacy. */
    agreementId: uuid("agreement_id").references(() => agreements.id, { onDelete: "cascade" }),
    /** The candidate decided on — the record dies with them. */
    personId: uuid("person_id")
      .notNull()
      .references(() => persons.id, { onDelete: "cascade" }),
    /** `EvaluationAspectStage` — which stage's aspects were answered; validated at the choke, stored as text. */
    stage: text("stage").$type<EvaluationAspectStage>().notNull(),
    /** `[{ aspect, type, answer }]` — the aspects as ANSWERED, text snapshotted at decision time; unanswered aspects have no entry. */
    aspectAnswers: jsonb("aspect_answers")
      .$type<EvaluationAspectAnswer[]>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    /** Deciding factor — free text (≤500 at the choke), org-internal, never candidate-visible. Null, never "". */
    decidingNote: text("deciding_note"),
    /** Questions to clarify in the interview — free text (≤500 at the choke); the interview evaluation surface reads the latest non-null per (job, person). Null, never "". */
    handoffNote: text("handoff_note"),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    check("candidacy_decision_records_stage_check", sql`${table.stage} IN ('doc', 'interview')`),
    // The seat names exactly one thing — the `requisitions_seat_check` posture.
    check(
      "candidacy_decision_records_seat_check",
      sql`num_nonnulls(${table.jobId}, ${table.agreementId}) = 1`,
    ),
    // The handoff read seam `latestDocDecisionHandoffs`: latest row per
    // (organization, job, person) — the interview evaluation surface's batch read.
    index("candidacy_decision_records_handoff_read_idx").on(
      table.organizationId,
      table.jobId,
      table.personId,
      table.createdAt,
    ),
    // The decision-detail read: this candidacy's latest record.
    index("candidacy_decision_records_candidacy_id_idx").on(table.candidacyId, table.createdAt),
    // Delete-path leading indexes (a persons / jobs FK column of a table that grows person × job).
    index("candidacy_decision_records_person_id_idx").on(table.personId),
    index("candidacy_decision_records_job_id_idx").on(table.jobId),
    index("candidacy_decision_records_agreement_id_idx").on(table.agreementId),
  ],
);

/**
 * Candidate suggestion responses: "No" and "Later" records stop the suggestion engine from re-showing the same ask,
 * and "written" records that the fact was written (the answers' history, read by the decision log).
 * The posture shared with `frame_consultation_dismissals` and `candidate_refusal_suggestion_dismissals`: only
 * the person's answer lands (the suggestions themselves are never persisted — read-time evaluation); a MUTABLE,
 * ERASABLE preference, deliberately NOT capture (no append-only trigger); dying with its person (`person_id`
 * CASCADEs — the `subscriptions` posture, ADR-0068 reasoning). What is this table's own: the key is
 * (person, rule_key, source_ref, kind) with no unique, so rows accumulate — one per answer, a re-answer to the
 * same ask included. Every suggestion is one FACT the person can add, and `source_ref` is that fact's own
 * identifier — the empty section's id or `proficiency:<normalized skill>` — never the
 * assessment's time, posting or chat message, so the reader takes the person's whole history in (dismissed_at, id) order
 * and folds it latest per `source_ref`: `kind='none'` suppresses that fact for good, however many postings
 * record it or companies ask for it again (a NEW fact — another skill, another section — surfaces on its own), `kind='later'` snoozes
 * it for `SUGGESTION_SNOOZE_DAYS` from `dismissed_at`, which is the snooze's origin and has readers here and
 * on the MCP surface. Rows keyed on a shape no live fact spells (a retired rule, an older key grammar) match
 * nothing and stay as dead data. The un-LIMITed read is bound by the number of answers the person has given:
 * the web action's form carries the `ruleKey` and `sourceRef` of the card it was shown, and
 * `dismiss_suggestion` asks the client for the pair `list_candidate_suggestions` returned (shape-validated,
 * not cross-checked against the listing), so growth is bounded by card showings on the web and by the
 * client's dismiss calls on the MCP surface — and a LIMIT would be unsafe, because cutting to the newest N
 * drops an older fact's `none` answer out of the fold and re-surfaces it. Written ONLY by the
 * `candidate-suggestions.ts` choke point (ADR-0101 registry).
 */
export const suggestionDismissals = pgTable(
  "suggestion_dismissals",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    personId: uuid("person_id")
      .notNull()
      .references(() => persons.id, { onDelete: "cascade" }),
    /**
     * The kind of fact the suggestion asked for (`suggestionRuleKeySchema` at the choke point; text,
     * never a PG enum). Derivable from `source_ref`'s shape; kept as the card's own spelling.
     */
    ruleKey: text("rule_key").$type<SuggestionRuleKey>().notNull(),
    /**
     * The suggestion's dismissal match key: the fact's own identifier — a section id (`work`, `skills`,
     * `desiredSalary`, `desiredLocations`, `basics`, `languages`, `education`, `certificates`) or
     * `proficiency:<normalized skill>`. A row keyed on a grammar no live fact spells any more (a
     * `question:<messageId>` key of the per-message era among them) matches nothing and is dead data.
     */
    sourceRef: text("source_ref").notNull(),
    /**
     * `"none"` = no (permanent for the fact) / `"later"` = later (snooze) — the person's two answers;
     * `"written"` = the coordinator's record that the fact was written: appended by the profile
     * save — the seat's inline line rides the same save — when a standing fact settles.
     * `written` is TRANSPARENT to the read's latest-per-`source_ref` fold: it never suppresses the fact —
     * the section's own emptiness decides — and never displaces the answer under it, so a `none` answer stays
     * permanent even after the fact was written and the section blanked again. Every row is one line of
     * the person's decision history (the `fact` arm of `listDecidedRecordsPage`).
     */
    kind: text("kind").$type<SuggestionDismissalKind>().notNull(),
    dismissedAt: timestamp("dismissed_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [index("suggestion_dismissals_person_idx").on(table.personId)],
);

/**
 * Frame-consultation responses: the person's answer to ONE frame
 * consultation card — "this axis of your search frame is hiding nearby jobs".
 * The posture shared with `suggestion_dismissals` and
 * `candidate_refusal_suggestion_dismissals`: only the person's answer lands
 * (the card itself is read-time derived and never persisted); a MUTABLE,
 * ERASABLE preference, deliberately NOT capture (no append-only trigger);
 * dying with its person (`person_id` CASCADEs). What is this table's own: the
 * key is (person, axis) with no unique, so rows accumulate — one per answer,
 * and taking either exit of the card writes this same row, so an answered
 * card never re-asks the next morning. The reader is not a latest-per-key
 * fold but a cooldown predicate: an axis is in cooldown while ANY of its rows
 * has `dismissed_at` younger than `FRAME_CONSULTATION_COOLDOWN_DAYS` at the
 * clock, so the period cuts what the read returns; past the cooldown the card
 * re-derives only while the threshold still holds. `dismissed_at` is the
 * cooldown's origin and has that one reader. Rows are bounded like the
 * sibling's — a card is answered only while shown. Written ONLY by the
 * `frame-consultation.ts` choke point (ADR-0101 registry).
 */
export const frameConsultationDismissals = pgTable(
  "frame_consultation_dismissals",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    personId: uuid("person_id")
      .notNull()
      .references(() => persons.id, { onDelete: "cascade" }),
    /** The dismissed axis (`JobFrameAxis` at the choke point; text, never a PG enum). */
    axis: text("axis").$type<JobFrameAxis>().notNull(),
    dismissedAt: timestamp("dismissed_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [index("frame_consultation_dismissals_person_idx").on(table.personId)],
);

/**
 * Both parties read the same drawn pair. Record the answer on that row so a decision on
 * one side reaches the other. Leave unanswered cards eligible for the daily release
 * (ADR-0235). Each draw derives the reserve from the `frame_matched` ledger and stored
 * ranking. Never persist the reserve. Record exposure separately in `impressions`
 * when drawing the card (ADR-0072).
 */
export const matchCards = pgTable(
  "match_cards",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    personId: uuid("person_id")
      .notNull()
      .references(() => persons.id, { onDelete: "cascade" }),
    jobId: uuid("job_id")
      .notNull()
      .references(() => jobs.id, { onDelete: "cascade" }),
    /** The job's owning organization at draw time — the company side's axis. */
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    /** When the card entered a round — the card's `waitingSince`, and the standing window's origin. */
    drawnAt: timestamp("drawn_at", { withTimezone: true }).defaultNow().notNull(),
    /** The person's draw count this card belongs to (1-based). */
    round: integer("round").notNull(),
    /** The card's place inside its round (0-based) — the draw's order, the stored ranking's strength first. */
    position: integer("position").notNull(),
    /** When the person answered on the card; NULL while open. */
    answeredAt: timestamp("answered_at", { withTimezone: true }),
    /** `interested` / `passed` — the answer's kind (text validated at the choke); NULL while open. */
    answer: text("answer").$type<"interested" | "passed">(),
    /** Stamped by the daily sweep when the card left the round unanswered; NULL otherwise. */
    releasedAt: timestamp("released_at", { withTimezone: true }),
    /**
     * matchwire's draft of the person's note to the company (D-087):
     * prepared when the card enters a round and replaced when the person asks for a new one — the
     * input box's initial text, visible to its owner alone; NULL until
     * prepared. Erasable working text, never capture (dies with the card).
     */
    draft: text("draft"),
    /** When `draft` was last written; NULL while no draft exists. */
    draftGeneratedAt: timestamp("draft_generated_at", { withTimezone: true }),
  },
  (table) => [
    check(
      "match_cards_draft_check",
      sql`(${table.draft} IS NULL) = (${table.draftGeneratedAt} IS NULL)`,
    ),
    // ONE open card per pair: the same job re-enters a later round only after the earlier card closed.
    uniqueIndex("match_cards_open_pair_unique")
      .on(table.personId, table.jobId)
      .where(sql`${table.answeredAt} IS NULL AND ${table.releasedAt} IS NULL`),
    index("match_cards_person_id_idx").on(table.personId),
    index("match_cards_job_id_idx").on(table.jobId),
    check("match_cards_round_check", sql`${table.round} > 0`),
    check("match_cards_position_check", sql`${table.position} >= 0`),
    check(
      "match_cards_answer_check",
      sql`(${table.answeredAt} IS NULL) = (${table.answer} IS NULL)`,
    ),
    check(
      "match_cards_answer_kind_check",
      sql`${table.answer} IS NULL OR ${table.answer} IN ('interested', 'passed')`,
    ),
  ],
);

/**
 * Employer ask response: the organization's answer (Yes / No / Later / Viewed draft) to ONE derived employer ask. The
 * asks themselves are never persisted (read-time evaluation over the report read model — the
 * `suggestion_dismissals` posture, employer edition); only the response row exists, ONE per `(organization, job,
 * rule, ref_key)` with latest-wins upsert (the conflict target). Mutable, erasable organization working state —
 * deliberately NOT capture (no append-only trigger), structurally PRIVATE (the writer publishes no
 * notification, no interest, no impression), and with no person columns (`no_person_data`). Dies with its job
 * (FK CASCADE). `rule`/`response` are text validated at the seam (never a PG enum); written ONLY through
 * `respondToAsk` (`employer-asks.ts`, ADR-0101).
 */
export const employerAskResponses = pgTable(
  "employer_ask_responses",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    jobId: uuid("job_id")
      .notNull()
      .references(() => jobs.id, { onDelete: "cascade" }),
    /** The catalog rule id (`employerAskRuleSchema` at the choke point). */
    rule: text("rule").$type<EmployerAskRule>().notNull(),
    /** Suppression identity within (job, rule): `''` for fact rules, the draft ref for rework. */
    refKey: text("ref_key").notNull().default(""),
    /** `have`/`none`/`later` (fact) or `viewed` (rework) — kind-coherence parsed at the seam. */
    response: text("response").$type<AskResponse>().notNull(),
    ...createdAtOnly,
  },
  (table) => [
    // The latest-wins upsert target.
    unique("employer_ask_responses_organization_job_id_rule_ref_key_unique").on(
      table.organizationId,
      table.jobId,
      table.rule,
      table.refKey,
    ),
  ],
);

/**
 * One registered source in the candidate's import tray: a file or
 * a URL, growing a draft fragment asynchronously. MUTABLE working state
 * owned by the person — the `draft` is read by the candidate alone (never
 * on any disclosure path), review consumption is recorded in
 * `draft.resolved`, and nothing here reaches the canonical document except
 * through the human review's `saveCandidateProfile` writes. `person_id`
 * CASCADEs (the subscriptions posture — erasable, deliberately NOT
 * capture; no append-only trigger). `ref` is the stored-object key or the
 * URL — never file contents and NEVER a credential; the pasted-text lane
 * keeps that invariant by carrying its body in the dedicated `content`
 * column with an empty `ref` (no storage dependency — paste works on
 * S3-less installs). The kind CHECK keeps
 * `'lapras'` so existing rows remain readable and deletable after that
 * integration was removed; no new `'lapras'` rows are written. Written only by
 * the `profile-import-sources.ts` choke point (ADR-0101).
 */
export const profileImportSources = pgTable(
  "profile_import_sources",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    personId: uuid("person_id")
      .notNull()
      .references(() => persons.id, { onDelete: "cascade" }),
    /** Source kind (`importSourceKindSchema` at the choke point; text, never a PG enum). */
    kind: text("kind").$type<ImportSourceKind>().notNull(),
    /** Stored-object key (files) or URL (url kind); the fixed string "lapras" for LAPRAS; `""` on `pasted_text`. */
    ref: text("ref").notNull(),
    /** Pasted text body (`pasted_text` rows only — no storage dependency); NULL on referenced kinds. */
    content: text("content"),
    /** Display attribution: file name / URL / "LAPRAS" — rides into review chips. */
    label: text("label").notNull(),
    status: text("status").$type<ImportSourceStatus>().notNull(),
    /** Worker stage while `processing` (`importSourceStageSchema`); NULL outside processing. */
    stage: text("stage").$type<ImportSourceStage>(),
    /** Closed failure-code vocabulary (`importSourceErrorCodeSchema`); i18n at read time. */
    error: text("error").$type<ImportSourceErrorCode>(),
    /** Draft fragment + review record; URL rows may carry it while queued/processing/failed. */
    draft: jsonb("draft").$type<ImportSourceDraft>(),
    /** Stored thumbnail object key (`imports/…/thumbnails/…`); NULL until rendered. Never file contents. */
    thumbnailRef: text("thumbnail_ref"),
    /** Thumbnail lane state (`importSourceThumbnailStatusSchema`); NULL = the row has no thumbnail lane. */
    thumbnailStatus: text("thumbnail_status").$type<ImportSourceThumbnailStatus>(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    // Serves the tray's person-scoped list (registration order).
    index("profile_import_sources_person_created_at_idx").on(table.personId, table.createdAt),
    // Mirrors `importSourceKindSchema` and `importSourceStatusSchema`.
    check(
      "profile_import_sources_kind_check",
      sql`${table.kind} IN ('file_json_resume', 'file_document', 'url', 'lapras', 'pasted_text')`,
    ),
    check(
      "profile_import_sources_status_check",
      sql`${table.status} IN ('queued', 'processing', 'drafted', 'failed')`,
    ),
    // Mirrors `importSourceStageSchema` (NULL passes — stage is processing-only).
    check("profile_import_sources_stage_check", sql`${table.stage} IN ('reading', 'extracting')`),
    // Mirrors `importSourceThumbnailStatusSchema` (NULL passes — ineligible kinds and pre-thumbnail rows).
    check(
      "profile_import_sources_thumbnail_status_check",
      sql`${table.thumbnailStatus} IN ('queued', 'processing', 'ready', 'failed')`,
    ),
    // Mirrors `importSourceErrorCodeSchema` (NULL passes — no failure): the
    // tray's sibling vocabulary columns CHECK together.
    check(
      "profile_import_sources_error_check",
      sql`${table.error} IS NULL OR ${table.error} IN ('unfetchable_url', 'fetch_failed', 'fetch_refused', 'content_too_large', 'unsupported_content_type', 'extraction_unavailable', 'no_extractable_content', 'extraction_failed', 'invalid_json_resume', 'storage_unavailable', 'unsupported_kind', 'connector_unauthorized', 'unsupported_format', 'upload_failed')`,
    ),
  ],
);

/**
 * One registered source in the employer import tray: a URL or a PDF, growing a face-specific draft fragment
 * asynchronously. The tray is ORG-OWNED working state — `job_id` is the face discriminator (NULL = company face
 * `/company`, non-NULL = job face `/jobs/:jobId/brief`) and the row deliberately has NO person column (the
 * `organization_profiles` posture: `no_person_data`, never on any erasure or disclosure path). Row lifecycle
 * and failure vocabulary are shared with the candidate tray (`importSourceStatusSchema` /
 * `importSourceErrorCodeSchema`); nothing here reaches `organization_profiles` or `jobs.posting` except through
 * a human's three review operations (there is no automatic confirmation). `ref` is the stored-object key or the URL —
 * never file contents, never a credential; the pasted-text lane keeps that invariant by carrying its body in the
 * dedicated `content` column with an empty `ref` (no storage dependency — paste works on S3-less installs). Written
 * ONLY by the `organization-import-sources.ts` choke point (ADR-0101).
 */
export const organizationImportSources = pgTable(
  "organization_import_sources",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    /** Face discriminator: NULL = company face, non-NULL = that job's face. */
    jobId: uuid("job_id").references(() => jobs.id, { onDelete: "cascade" }),
    /** Source kind (`orgImportSourceKindSchema` at the choke point; text, never a PG enum). */
    kind: text("kind").$type<OrgImportSourceKind>().notNull(),
    /** Stored-object key (`imports/org/<organization>/…`) or URL; empty string on `pasted_text` rows. */
    ref: text("ref").notNull(),
    /** Pasted text body (`pasted_text` rows only — no storage dependency); NULL on referenced kinds. */
    content: text("content"),
    /** Display attribution: file name / URL — rides into the draft chips; a confirmed fact carries no provenance (D-156). */
    label: text("label").notNull(),
    status: text("status").$type<ImportSourceStatus>().notNull(),
    /** Worker stage while `processing` (`importSourceStageSchema`); NULL outside processing. */
    stage: text("stage").$type<ImportSourceStage>(),
    /** Closed failure-code vocabulary (`importSourceErrorCodeSchema`); i18n at read time. */
    error: text("error").$type<ImportSourceErrorCode>(),
    /** The grown face-specific fragment + review consumption record; NULL until drafted. */
    draft: jsonb("draft").$type<EmployerImportDraft>(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    // Serves both faces' tray lists (registration order): the company face
    // filters job_id IS NULL, the job face filters job_id = $1 — one
    // organization-first index carries both.
    index("organization_import_sources_organization_job_created_at_idx").on(
      table.organizationId,
      table.jobId,
      table.createdAt,
    ),
    // Mirrors `orgImportSourceKindSchema` / the shared `importSourceStatusSchema`.
    check(
      "organization_import_sources_kind_check",
      sql`${table.kind} IN ('url', 'file_document', 'pasted_text', 'google_drive_file', 'notion_page')`,
    ),
    check(
      "organization_import_sources_status_check",
      sql`${table.status} IN ('queued', 'processing', 'drafted', 'failed')`,
    ),
    // Mirrors `importSourceStageSchema` (NULL passes — stage is processing-only).
    check(
      "organization_import_sources_stage_check",
      sql`${table.stage} IN ('reading', 'extracting')`,
    ),
    // Mirrors `importSourceErrorCodeSchema` (NULL passes — no failure): the
    // tray's sibling vocabulary columns CHECK together.
    check(
      "organization_import_sources_error_check",
      sql`${table.error} IS NULL OR ${table.error} IN ('unfetchable_url', 'fetch_failed', 'fetch_refused', 'content_too_large', 'unsupported_content_type', 'extraction_unavailable', 'no_extractable_content', 'extraction_failed', 'invalid_json_resume', 'storage_unavailable', 'unsupported_kind', 'connector_unauthorized', 'unsupported_format', 'upload_failed')`,
    ),
  ],
);

/**
 * Organization-scoped outbound OAuth connections to external import sources
 * (Google Drive / Notion — ADR-0148). The connection is the ORGANIZATION's
 * asset: one per (organization, provider), replaced on reconnect. It does not
 * record who connected it, and it stays when a staff member leaves. A person's
 * erasure deletes a Google Drive row whose account address is proved to be
 * the person's.
 * Tokens are stored plaintext (outbound tokens must be replayable — ADR-0148
 * records the posture); every read that reaches a UI goes through the
 * token-free view projection in the one choke module
 * (`organization-source-connections.ts`). `invalid_at` is the worker's
 * refresh-death mark — reconnecting (upsert) clears it.
 */
export const organizationSourceConnections = pgTable(
  "organization_source_connections",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    /** Connector provider (`importConnectorProviderSchema` at the choke point; text, never a PG enum). */
    provider: text("provider").$type<ImportConnectorProvider>().notNull(),
    accessToken: text("access_token").notNull(),
    /** NULL for providers whose tokens never expire (Notion). */
    refreshToken: text("refresh_token"),
    accessTokenExpiresAt: timestamp("access_token_expires_at", { withTimezone: true }),
    /** The granted scope string saved at connect time; `connectorScopeSatisfied` reads it for the reconnect verdict. */
    scope: text("scope"),
    /** Human attribution of WHAT is connected: Drive = account email, Notion = workspace name. */
    accountLabel: text("account_label").notNull(),
    /** Refresh permanently failed (revoked upstream); cleared by reconnecting. */
    invalidAt: timestamp("invalid_at", { withTimezone: true }),
    ...timestamps,
  },
  (table) => [
    unique("organization_source_connections_org_provider_unique").on(
      table.organizationId,
      table.provider,
    ),
    check(
      "organization_source_connections_provider_check",
      sql`${table.provider} IN ('google_drive', 'notion')`,
    ),
  ],
);

/**
 * The candidate's own calendar connections (ADR-0169) — a PERSON-scoped
 * outbound OAuth axis, deliberately distinct from the organization-scoped
 * import connections above: a calendar is a personal asset, so rows CASCADE
 * with the person and one person may hold several accounts (personal login +
 * work calendar) under UNIQUE(person, provider, external account). The grant
 * only ever covers free/busy — busy intervals are displayed on the
 * availability grid and never persisted, and nothing here auto-writes
 * `availability_slots`. Tokens are stored plaintext like ADR-0148 (outbound
 * tokens must be replayable); every UI-bound read goes through the token-free
 * view projection in the one choke module (`person-calendar-connections.ts`).
 * `invalid_at` is the refresh-death mark — reconnecting (upsert) clears it.
 */
export const personCalendarConnections = pgTable(
  "person_calendar_connections",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    personId: uuid("person_id")
      .notNull()
      .references(() => persons.id, { onDelete: "cascade" }),
    /** Calendar provider (`calendarConnectorProviderSchema` at the choke point; text, never a PG enum). */
    provider: text("provider").$type<CalendarConnectorProvider>().notNull(),
    /** The provider's stable account id (Google's `sub`) — the multi-account UNIQUE axis. */
    externalAccountId: text("external_account_id").notNull(),
    /** Display-only account identification — provider emails can change; `external_account_id` stays. */
    accountEmail: text("account_email").notNull(),
    accessToken: text("access_token").notNull(),
    /** NULL when the provider withheld one — the row still saves; expiry then marks it invalid. */
    refreshToken: text("refresh_token"),
    accessTokenExpiresAt: timestamp("access_token_expires_at", { withTimezone: true }),
    /** The granted scope string saved at connect time; `connectorScopeSatisfied` reads it for the reconnect verdict. */
    scope: text("scope"),
    /** Refresh permanently failed (revoked upstream); cleared by reconnecting. */
    invalidAt: timestamp("invalid_at", { withTimezone: true }),
    ...timestamps,
  },
  (table) => [
    unique("person_calendar_connections_person_provider_account_unique").on(
      table.personId,
      table.provider,
      table.externalAccountId,
    ),
    check(
      "person_calendar_connections_provider_check",
      sql`${table.provider} IN ('google_calendar')`,
    ),
  ],
);

/**
 * One row per tenure with an organization (ADR-0066). When staff record a
 * hire, `transitionCandidacy` can end the previous tenure and insert the new
 * one in a single transaction. The partial unique index permits only one
 * active tenure per person and organization. Deleting the person erases
 * their tenures. Transition history and the hired outcome record the event.
 */
export const employments = pgTable(
  "employments",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    personId: uuid("person_id")
      .notNull()
      .references(() => persons.id, { onDelete: "cascade" }),
    /** The employing organization. */
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    /** The candidacy that converted — required iff `source = 'converted'` (CHECK below). */
    candidacyId: uuid("candidacy_id").references(() => candidacies.id, { onDelete: "cascade" }),
    title: text("title"),
    employmentType: text("employment_type").$type<EmploymentType>(),
    startDate: date("start_date").notNull(),
    endDate: date("end_date"),
    state: text("state").$type<EmploymentState>().notNull(),
    source: text("source").$type<EmploymentSource>().notNull(),
    /** `resignation` | `termination` | `internal_move`, present iff `state = 'ended'` (the CHECK below). */
    endReason: text("end_reason").$type<EndPriorEmployment["reason"]>(),
    ...createdAtOnly,
  },
  (table) => [
    // ONE active tenure per person per organization — the concurrency
    // backstop of the writer's conflict check.
    uniqueIndex("employments_active_unique")
      .on(table.organizationId, table.personId)
      .where(sql`${table.state} = 'active'`),
    index("employments_organization_id_idx").on(table.organizationId),
    index("employments_person_id_idx").on(table.personId),
    index("employments_candidacy_id_idx").on(table.candidacyId),
    check(
      "employments_ended_end_date_check",
      sql`(${table.state} = 'ended') = (${table.endDate} IS NOT NULL)`,
    ),
    check(
      "employments_ended_end_reason_check",
      sql`(${table.state} = 'ended') = (${table.endReason} IS NOT NULL)`,
    ),
    check(
      "employments_converted_candidacy_check",
      sql`(${table.source} = 'converted') = (${table.candidacyId} IS NOT NULL)`,
    ),
    check(
      "employments_date_order_check",
      sql`${table.endDate} IS NULL OR ${table.startDate} <= ${table.endDate}`,
    ),
  ],
);

// ---------------------------------------------------------------------------
// Protected-attribute compartment (ADR-0064 boundary only).
// ---------------------------------------------------------------------------

export const restrictedSchema = pgSchema("restricted");

/**
 * The protected-attribute compartment (ADR-0064 boundary only): a dedicated
 * Postgres schema so the isolation is structural — nothing in `public` joins
 * it. Kept as the vessel the legal line needs (product canon §4), values still
 * empty. The only intended WRITER is the person's own consent-backed
 * self-declaration through one future choke function in this package (UI and
 * MCP with the same scope; the person's connected AI is the person's means),
 * each row citing the authorizing `consent_records.id` in `consent_ref`; the
 * coordinator never infers or proxies a value. No row-level READER in `public`
 * exists or ever will — protected attributes enter no matching, ordering,
 * disclosure or summary; the only row readers are the person (view, correct,
 * withdraw — the same choke function) and erasure (ON DELETE CASCADE from
 * `persons`), and a fairness audit reads aggregates only, never a row. NOT
 * append-only because the person may correct or withdraw. Collection is
 * regulation-asymmetric per `kind`: in Japan gender and nationality are
 * ordinary PII, while the APPI Art. 20(2) categories need explicit opt-in
 * consent.
 */
export const protectedAttributes = restrictedSchema.table("protected_attributes", {
  id: uuid("id").primaryKey().defaultRandom(),
  personId: uuid("person_id")
    .notNull()
    .references(() => persons.id, { onDelete: "cascade" }),
  kind: text("kind").notNull(),
  value: jsonb("value"),
  consentRef: text("consent_ref"),
  collectedAt: timestamp("collected_at", { withTimezone: true }).defaultNow().notNull(),
});

// ---------------------------------------------------------------------------
// Candidate auth realm (ADR-0098) — better-auth-owned tables for the
// CANDIDATE realm only (the staff realm gets its own `staff_auth_*` set; the
// two realms never share credential storage). Hand-transcribed from the
// better-auth v1.6 core schema: TS property names MUST match better-auth's
// camelCase field names (the drizzle adapter resolves fields by property),
// while the SQL names follow this repo's snake_case convention. better-auth
// owns the row lifecycle; the app links each auth user to its `persons`
// anchor via `person_id` (set in the user-create hook, never client-input).
// ---------------------------------------------------------------------------

/**
 * The candidate realm's account row — one per signed-up candidate, linked to its
 * `persons` anchor by `person_id`. Every other table in this block hangs off it.
 */
export const candidateAuthUsers = pgTable(
  "candidate_auth_users",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    name: text("name").notNull(),
    email: text("email").notNull().unique(),
    emailVerified: boolean("email_verified").notNull().default(false),
    image: text("image"),
    // twoFactor plugin user extension (field name: twoFactorEnabled) —
    // candidate-chosen, never enforced (ADR-0098).
    twoFactorEnabled: boolean("two_factor_enabled").default(false),
    personId: uuid("person_id")
      .notNull()
      .references(() => persons.id, { onDelete: "cascade" }),
    ...timestamps,
  },
  (table) => [
    index("candidate_auth_users_person_id_idx").on(table.personId),
    // ADR-0153 keystone backstop — better-auth writes ride the same ceiling.
    check("candidate_auth_users_email_length_check", sql`char_length(${table.email}) <= 254`),
  ],
);

/** Live candidate sign-in sessions — one row per issued session token. */
export const candidateAuthSessions = pgTable(
  "candidate_auth_sessions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    token: text("token").notNull().unique(),
    ipAddress: text("ip_address"),
    userAgent: text("user_agent"),
    userId: uuid("user_id")
      .notNull()
      .references(() => candidateAuthUsers.id, { onDelete: "cascade" }),
    // When this session's person last proved who they are: a sign-in, or a
    // password typed and accepted afterwards. Written by the application
    // only; a session with no value was not verified recently.
    lastVerifiedAt: timestamp("last_verified_at", { withTimezone: true }),
    ...timestamps,
  },
  (table) => [
    index("candidate_auth_sessions_user_id_idx").on(table.userId),
    // No organization column: a candidate belongs to no organization (ADR-0070).
  ],
);

/**
 * The sign-in methods of a candidate account: the password hash for the
 * email/password provider, and the account id at each linked OAuth provider.
 * Every write stores null in the token, expiry and scope columns, because the
 * product never calls a sign-in provider again (ADR-0098). The columns stay
 * because the auth library requires them.
 */
export const candidateAuthAccounts = pgTable(
  "candidate_auth_accounts",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    accountId: text("account_id").notNull(),
    providerId: text("provider_id").notNull(),
    userId: uuid("user_id")
      .notNull()
      .references(() => candidateAuthUsers.id, { onDelete: "cascade" }),
    accessToken: text("access_token"),
    refreshToken: text("refresh_token"),
    idToken: text("id_token"),
    accessTokenExpiresAt: timestamp("access_token_expires_at", { withTimezone: true }),
    refreshTokenExpiresAt: timestamp("refresh_token_expires_at", { withTimezone: true }),
    scope: text("scope"),
    password: text("password"),
    ...timestamps,
  },
  (table) => [index("candidate_auth_accounts_user_id_idx").on(table.userId)],
);

/**
 * Short-lived candidate verification tokens (email verification, password reset),
 * addressed by `identifier` rather than by user — the row precedes, or outlives,
 * the account it speaks for.
 */
export const candidateAuthVerifications = pgTable(
  "candidate_auth_verifications",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    identifier: text("identifier").notNull(),
    value: text("value").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    ...timestamps,
  },
  (table) => [
    index("candidate_auth_verifications_identifier_idx").on(table.identifier),
    // Token/state store with no user/organization linkage.
  ],
);

/**
 * twoFactor plugin table for the CANDIDATE realm (TOTP secret + encrypted
 * backup codes + lockout) — the staff table's shape verbatim; the two realms
 * never share credential storage (ADR-0098).
 */
export const candidateAuthTwoFactors = pgTable(
  "candidate_auth_two_factors",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    secret: text("secret").notNull(),
    backupCodes: text("backup_codes").notNull(),
    userId: uuid("user_id")
      .notNull()
      .references(() => candidateAuthUsers.id, { onDelete: "cascade" }),
    verified: boolean("verified").default(true),
    failedVerificationCount: integer("failed_verification_count").default(0),
    lockedUntil: timestamp("locked_until", { withTimezone: true }),
  },
  (table) => [
    // No index on `secret`: better-auth declares one but never queries by it,
    // and indexing the TOTP secret would duplicate secret material on disk.
    index("candidate_auth_two_factors_user_id_idx").on(table.userId),
  ],
);

/** passkey plugin table for the CANDIDATE realm (WebAuthn credentials). */
export const candidateAuthPasskeys = pgTable(
  "candidate_auth_passkeys",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    name: text("name"),
    publicKey: text("public_key").notNull(),
    userId: uuid("user_id")
      .notNull()
      .references(() => candidateAuthUsers.id, { onDelete: "cascade" }),
    credentialID: text("credential_id").notNull(),
    counter: integer("counter").notNull(),
    deviceType: text("device_type").notNull(),
    backedUp: boolean("backed_up").notNull(),
    transports: text("transports"),
    createdAt: timestamp("created_at", { withTimezone: true }),
    aaguid: text("aaguid"),
  },
  (table) => [
    index("candidate_auth_passkeys_credential_id_idx").on(table.credentialID),
    index("candidate_auth_passkeys_user_id_idx").on(table.userId),
  ],
);

// ---------------------------------------------------------------------------
// Candidate-realm MCP OAuth 2.1 surface — `@better-auth/mcp`'s
// tables (the 1.7 oauth-provider schema), candidate realm ONLY: tokens minted here are
// always person-bound through `candidate_auth_users.person_id` (user_id is
// NOT NULL on tokens/consents — an unbound OAuth token cannot exist by
// construction). Same hand-transcription rules as the block above: TS
// property names match better-auth's camelCase fields, SQL names stay
// snake_case. The staff realm carries the symmetric `staff_auth_oauth_*`
// set below (ADR-0175: connect-time authorization is realm-symmetric;
// Bearer API keys remain the separate unattended lane).
// ---------------------------------------------------------------------------

/**
 * OAuth 2.1 clients of the candidate realm's MCP surface, in either of the two
 * forms the authorization server accepts: RFC 7591 dynamic registration
 * (`client_discovery_id` null) or a Client ID Metadata Document
 * (`client_discovery_id = "cimd"`, `client_id` the document's HTTPS URL).
 * `client_id` — not `id` — is what the tokens and consents below reference.
 */
export const candidateAuthOauthClients = pgTable(
  "candidate_auth_oauth_clients",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    // Nullable although better-auth models it required: RFC 7591 dynamic
    // client registration admits a request without `client_name`, and the
    // register endpoint passes the missing field straight through.
    name: text("name"),
    icon: text("icon"),
    // RFC 7591 registration metadata the plugin keeps verbatim (json in the
    // 1.7 schema).
    metadata: jsonb("metadata"),
    clientId: text("client_id").notNull().unique(),
    clientSecret: text("client_secret"),
    // The better-auth 1.7 `oauthClient` columns: the plugin owns
    // every value (registration and discovery write them; nothing in
    // matchwire reads them); `redirect_uris` is the one the plugin models
    // required. This one names the form the client arrived in: null for an
    // RFC 7591 dynamic registration, "cimd" for a client resolved from its
    // Client ID Metadata Document — then `client_id` is the
    // document's HTTPS URL, `name` its `client_name`, and the plugin
    // refreshes the row from the document.
    clientDiscoveryId: text("client_discovery_id"),
    skipConsent: boolean("skip_consent"),
    enableEndSession: boolean("enable_end_session"),
    subjectType: text("subject_type"),
    // The DCR-registered scope allowlist — a better-auth-owned array; a
    // scope-less authorize request mints exactly this set.
    scopes: text("scopes").array(),
    clientCredentialsScopes: text("client_credentials_scopes").array().default(sql`'{}'::text[]`),
    uri: text("uri"),
    contacts: text("contacts").array(),
    tos: text("tos"),
    policy: text("policy"),
    softwareId: text("software_id"),
    softwareVersion: text("software_version"),
    softwareStatement: text("software_statement"),
    redirectUris: text("redirect_uris").array().notNull(),
    postLogoutRedirectUris: text("post_logout_redirect_uris").array(),
    backchannelLogoutUri: text("backchannel_logout_uri"),
    backchannelLogoutSessionRequired: boolean("backchannel_logout_session_required"),
    tokenEndpointAuthMethod: text("token_endpoint_auth_method"),
    applicationType: text("application_type"),
    jwks: text("jwks"),
    jwksUri: text("jwks_uri"),
    grantTypes: text("grant_types").array(),
    responseTypes: text("response_types").array(),
    requirePKCE: boolean("require_pkce"),
    dpopBoundAccessTokens: boolean("dpop_bound_access_tokens").default(false),
    referenceId: text("reference_id"),
    disabled: boolean("disabled").notNull().default(false),
    // SET NULL, deviating from better-auth's declared CASCADE: the registrant
    // link is provenance, not ownership — a client row registered while some
    // user's session happened to be present may later hold OTHER persons'
    // tokens/consents (which cascade from THIS row via client_id), so erasing
    // the registrant must not destroy everyone else's connections.
    userId: uuid("user_id").references(() => candidateAuthUsers.id, { onDelete: "set null" }),
    ...timestamps,
  },
  (table) => [index("candidate_auth_oauth_clients_user_id_idx").on(table.userId)],
);

/**
 * Access tokens minted for one OAuth client acting for one candidate (the
 * refresh tokens live in their own table since better-auth 1.7). Always
 * person-bound: `user_id` is NOT NULL, so an unattributable token cannot
 * exist by construction.
 */
export const candidateAuthOauthAccessTokens = pgTable(
  "candidate_auth_oauth_access_tokens",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    clientId: text("client_id")
      .notNull()
      .references(() => candidateAuthOauthClients.clientId, { onDelete: "cascade" }),
    // NOT NULL although better-auth models it optional: every token is minted
    // through the consent flow with a live candidate session, so the
    // person-binding invariant is DB-enforced, not convention.
    userId: uuid("user_id")
      .notNull()
      .references(() => candidateAuthUsers.id, { onDelete: "cascade" }),
    // The better-auth 1.7 `oauthAccessToken` columns: `token` is
    // the SHA-256 of the issued secret (the plugin's `storeTokens: "hashed"`;
    // `hashOAuthToken` in oauth-tokens.ts is the resolvers' twin of that
    // hasher), `session_id` records the session the grant ran under (a
    // sign-out deletes that row and leaves the token as it is; the resolvers
    // never gate on it, so neither a sign-out nor an expired-but-present
    // staff session ends the connection), `refresh_id` chains it to
    // the refresh token that minted it (the refresh row's deletion takes it
    // along). Nullable like the plugin models it: a JWT access token has no
    // stored secret.
    token: text("token").unique(),
    sessionId: uuid("session_id").references(() => candidateAuthSessions.id, {
      onDelete: "set null",
    }),
    referenceId: text("reference_id"),
    authorizationCodeId: text("authorization_code_id"),
    resources: text("resources").array(),
    requestedUserInfoClaims: text("requested_user_info_claims").array(),
    refreshId: uuid("refresh_id").references(() => candidateAuthOauthRefreshTokens.id, {
      onDelete: "cascade",
    }),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    revoked: timestamp("revoked", { withTimezone: true }),
    confirmation: jsonb("confirmation"),
    // better-auth-owned array (the 1.7 shape of the scope grant).
    scopes: text("scopes").array().notNull(),
    ...createdAtOnly,
  },
  (table) => [
    index("candidate_auth_oauth_access_tokens_client_id_idx").on(table.clientId),
    index("candidate_auth_oauth_access_tokens_user_id_idx").on(table.userId),
    index("candidate_auth_oauth_access_tokens_session_id_idx").on(table.sessionId),
    index("candidate_auth_oauth_access_tokens_authorization_code_id_idx").on(
      table.authorizationCodeId,
    ),
    index("candidate_auth_oauth_access_tokens_refresh_id_idx").on(table.refreshId),
  ],
);

/**
 * A candidate's standing consent to one client: the scopes granted on the
 * consent screen (a denial writes no row). Dies with either the client or the
 * candidate.
 */
export const candidateAuthOauthConsents = pgTable(
  "candidate_auth_oauth_consents",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    clientId: text("client_id")
      .notNull()
      .references(() => candidateAuthOauthClients.clientId, { onDelete: "cascade" }),
    userId: uuid("user_id")
      .notNull()
      .references(() => candidateAuthUsers.id, { onDelete: "cascade" }),
    // better-auth-owned array (the 1.7 shape of the scope grant).
    scopes: text("scopes").array().notNull(),
    // The plugin keys a standing consent on `(client_id, user_id,
    // reference_id)` and updates it in place, so one row per pair is the
    // 1.7 shape; a denial writes nothing (there is no `consent_given`).
    referenceId: text("reference_id"),
    resources: text("resources").array(),
    requestedUserInfoClaims: text("requested_user_info_claims").array(),
    ...timestamps,
  },
  (table) => [
    index("candidate_auth_oauth_consents_client_id_idx").on(table.clientId),
    index("candidate_auth_oauth_consents_user_id_idx").on(table.userId),
  ],
);

/**
 * Protected resources the candidate realm's authorization server issues tokens
 * for (better-auth 1.7 `oauthResource`): exactly one row per realm —
 * the canonical MCP URL — seeded by the plugin at init (`insertOnly`), never
 * written by matchwire. No person data.
 */
export const candidateAuthOauthResources = pgTable("candidate_auth_oauth_resources", {
  id: uuid("id").primaryKey().defaultRandom(),
  identifier: text("identifier").notNull().unique(),
  name: text("name").notNull(),
  accessTokenTtl: integer("access_token_ttl"),
  refreshTokenTtl: integer("refresh_token_ttl"),
  signingAlgorithm: text("signing_algorithm"),
  signingKeyId: text("signing_key_id"),
  allowedScopes: text("allowed_scopes").array(),
  customClaims: jsonb("custom_claims"),
  dpopBoundAccessTokensRequired: boolean("dpop_bound_access_tokens_required")
    .notNull()
    .default(false),
  disabled: boolean("disabled").notNull().default(false),
  policyVersion: integer("policy_version").notNull().default(1),
  metadata: jsonb("metadata"),
  ...timestamps,
});

/**
 * The client ↔ resource link table (better-auth 1.7 `oauthClientResource`). Authoritative only
 * under `enforcePerClientResources: true`, which
 * both realms leave OFF (one resource per realm makes the link a tautology);
 * the plugin still writes a row per dynamic registration. No person data.
 */
export const candidateAuthOauthClientResources = pgTable(
  "candidate_auth_oauth_client_resources",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    clientId: text("client_id")
      .notNull()
      .references(() => candidateAuthOauthClients.clientId, { onDelete: "cascade" }),
    resourceId: text("resource_id")
      .notNull()
      .references(() => candidateAuthOauthResources.identifier, { onDelete: "cascade" }),
    metadata: jsonb("metadata"),
    ...createdAtOnly,
  },
  (table) => [
    uniqueIndex("candidate_auth_oauth_client_resources_client_resource_unique").on(
      table.clientId,
      table.resourceId,
    ),
    index("candidate_auth_oauth_client_resources_resource_id_idx").on(table.resourceId),
  ],
);

/**
 * Refresh tokens minted with `offline_access` for one OAuth client acting
 * for one candidate (better-auth 1.7 `oauthRefreshToken`) — their own
 * table now, one row per rotation. `token` is the SHA-256 of the issued
 * secret. Person-bound like the access tokens: `user_id` is NOT NULL (better-
 * auth models it required here too), so the erasure CASCADE and member
 * removal reach every row through the one user FK. A refresh token outlives
 * the session that issued it (`session_id` SET NULL), which is what keeps an
 * MCP connection alive across sign-out and the staff realm's 12-hour
 * absolute session.
 */
export const candidateAuthOauthRefreshTokens = pgTable(
  "candidate_auth_oauth_refresh_tokens",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    token: text("token").notNull().unique(),
    clientId: text("client_id")
      .notNull()
      .references(() => candidateAuthOauthClients.clientId, { onDelete: "cascade" }),
    sessionId: uuid("session_id").references(() => candidateAuthSessions.id, {
      onDelete: "set null",
    }),
    userId: uuid("user_id")
      .notNull()
      .references(() => candidateAuthUsers.id, { onDelete: "cascade" }),
    referenceId: text("reference_id"),
    authorizationCodeId: text("authorization_code_id"),
    resources: text("resources").array(),
    requestedUserInfoClaims: text("requested_user_info_claims").array(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    revoked: timestamp("revoked", { withTimezone: true }),
    rotatedAt: timestamp("rotated_at", { withTimezone: true }),
    rotationReplayResponse: text("rotation_replay_response"),
    rotationReplayExpiresAt: timestamp("rotation_replay_expires_at", { withTimezone: true }),
    authTime: timestamp("auth_time", { withTimezone: true }),
    confirmation: jsonb("confirmation"),
    // better-auth-owned array (the 1.7 shape of the scope grant).
    scopes: text("scopes").array().notNull(),
  },
  (table) => [
    index("candidate_auth_oauth_refresh_tokens_client_id_idx").on(table.clientId),
    index("candidate_auth_oauth_refresh_tokens_session_id_idx").on(table.sessionId),
    index("candidate_auth_oauth_refresh_tokens_user_id_idx").on(table.userId),
    index("candidate_auth_oauth_refresh_tokens_authorization_code_id_idx").on(
      table.authorizationCodeId,
    ),
  ],
);

/**
 * Single-use `private_key_jwt` client-assertion ids (better-auth 1.7
 * `oauthClientAssertion`): the plugin passes the id — a digest of
 * the per-client `jti` — so the primary key is text, the one place the
 * realm's uuid id generation is bypassed. The plugin uses the row to refuse
 * a second use of the same assertion. ADR-0098 says why both realms accept
 * the method and when the row is deleted. No person data.
 */
export const candidateAuthOauthClientAssertions = pgTable(
  "candidate_auth_oauth_client_assertions",
  {
    id: text("id").primaryKey(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  },
);

// ---------------------------------------------------------------------------
// Company-staff auth realm (ADR-0098) — the second better-auth
// instance's tables. Same transcription rules as `candidate_auth_*` above,
// plus the twoFactor plugin's user column + table and the passkey plugin's
// credential table. Invite-only: rows appear through the invitation
// acceptance flow (`org_staff_invitations` below) or `bootstrap-admin`,
// never a public sign-up.
// ---------------------------------------------------------------------------

/**
 * The staff realm's account row — one per company user. Unlike its candidate
 * twin it carries two anchors: the `persons` identity and the `organizations` seat
 * the user acts for, so the organization is known from the session alone.
 */
export const staffAuthUsers = pgTable(
  "staff_auth_users",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    name: text("name").notNull(),
    email: text("email").notNull().unique(),
    emailVerified: boolean("email_verified").notNull().default(false),
    image: text("image"),
    // twoFactor plugin user extension (field name: twoFactorEnabled).
    twoFactorEnabled: boolean("two_factor_enabled").default(false),
    // bootstrap-admin creates its account with true; the staff
    // gate holds every company surface at /org/onboarding
    // until the terminal-printed initial password is replaced. Invitation
    // acceptance (a self-chosen password) leaves it false.
    requirePasswordChange: boolean("require_password_change").notNull().default(false),
    personId: uuid("person_id")
      .notNull()
      .references(() => persons.id, { onDelete: "cascade" }),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    ...timestamps,
  },
  (table) => [
    index("staff_auth_users_person_id_idx").on(table.personId),
    index("staff_auth_users_organization_id_idx").on(table.organizationId),
    // ADR-0153 keystone backstop — better-auth writes ride the same ceiling.
    check("staff_auth_users_email_length_check", sql`char_length(${table.email}) <= 254`),
  ],
);

/**
 * Live staff sign-in sessions — one row per issued session token. Sessions born of
 * a tenant-IdP SSO callback are marked by `sso_provider_id` and satisfy the
 * organization's two-factor gate on the IdP's behalf.
 */
export const staffAuthSessions = pgTable(
  "staff_auth_sessions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    token: text("token").notNull().unique(),
    ipAddress: text("ip_address"),
    userAgent: text("user_agent"),
    // Set only when the session was established by a tenant-IdP SSO callback;
    // such sessions satisfy the organization two-factor gate (MFA delegated to the
    // IdP). Plain text, no FK: a 12h-absolute session outlives provider edits.
    ssoProviderId: text("sso_provider_id"),
    userId: uuid("user_id")
      .notNull()
      .references(() => staffAuthUsers.id, { onDelete: "cascade" }),
    // The candidate table's column of the same name, with the same meaning.
    lastVerifiedAt: timestamp("last_verified_at", { withTimezone: true }),
    ...timestamps,
  },
  (table) => [index("staff_auth_sessions_user_id_idx").on(table.userId)],
);

/**
 * The sign-in methods of a staff account: the password hash for the email/password
 * provider, and the account id at each linked provider. The candidate table's
 * shape verbatim, with the same null token columns — the two realms never share a
 * row.
 */
export const staffAuthAccounts = pgTable(
  "staff_auth_accounts",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    accountId: text("account_id").notNull(),
    providerId: text("provider_id").notNull(),
    userId: uuid("user_id")
      .notNull()
      .references(() => staffAuthUsers.id, { onDelete: "cascade" }),
    accessToken: text("access_token"),
    refreshToken: text("refresh_token"),
    idToken: text("id_token"),
    accessTokenExpiresAt: timestamp("access_token_expires_at", { withTimezone: true }),
    refreshTokenExpiresAt: timestamp("refresh_token_expires_at", { withTimezone: true }),
    scope: text("scope"),
    password: text("password"),
    ...timestamps,
  },
  (table) => [index("staff_auth_accounts_user_id_idx").on(table.userId)],
);

/**
 * Short-lived staff verification tokens (email verification, password reset),
 * addressed by `identifier` rather than by user — invitation acceptance mints one
 * before any staff account exists to point at.
 */
export const staffAuthVerifications = pgTable(
  "staff_auth_verifications",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    identifier: text("identifier").notNull(),
    value: text("value").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    ...timestamps,
  },
  (table) => [index("staff_auth_verifications_identifier_idx").on(table.identifier)],
);

/** twoFactor plugin table (TOTP secret + encrypted backup codes + lockout). */
export const staffAuthTwoFactors = pgTable(
  "staff_auth_two_factors",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    secret: text("secret").notNull(),
    backupCodes: text("backup_codes").notNull(),
    userId: uuid("user_id")
      .notNull()
      .references(() => staffAuthUsers.id, { onDelete: "cascade" }),
    verified: boolean("verified").default(true),
    failedVerificationCount: integer("failed_verification_count").default(0),
    lockedUntil: timestamp("locked_until", { withTimezone: true }),
  },
  (table) => [
    // No index on `secret`: better-auth declares one but never queries by it,
    // and indexing the TOTP secret would duplicate secret material on disk.
    index("staff_auth_two_factors_user_id_idx").on(table.userId),
  ],
);

/** passkey plugin table (WebAuthn credentials; property names are the plugin's). */
export const staffAuthPasskeys = pgTable(
  "staff_auth_passkeys",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    name: text("name"),
    publicKey: text("public_key").notNull(),
    userId: uuid("user_id")
      .notNull()
      .references(() => staffAuthUsers.id, { onDelete: "cascade" }),
    credentialID: text("credential_id").notNull(),
    counter: integer("counter").notNull(),
    deviceType: text("device_type").notNull(),
    backedUp: boolean("backed_up").notNull(),
    transports: text("transports"),
    createdAt: timestamp("created_at", { withTimezone: true }),
    aaguid: text("aaguid"),
  },
  (table) => [
    index("staff_auth_passkeys_credential_id_idx").on(table.credentialID),
    index("staff_auth_passkeys_user_id_idx").on(table.userId),
  ],
);

// ---------------------------------------------------------------------------
// Staff-realm MCP OAuth 2.1 surface (ADR-0175) — the candidate set's
// symmetric twin over `staff_auth_users`. Tokens minted here are always
// person-bound AND organization-bound at once: `staff_auth_users` carries
// NOT NULL `person_id` and `organization_id`, so member removal, the EE
// side's deprovisioning, and person erasure all reach these rows through the ONE
// user FK (ADR-0175 R4 — no separate revocation wiring to forget).
// ---------------------------------------------------------------------------

/**
 * OAuth 2.1 clients of the staff realm's MCP surface, in either of the two
 * forms the authorization server accepts: RFC 7591 dynamic registration
 * (`client_discovery_id` null) or a Client ID Metadata Document
 * (`client_discovery_id = "cimd"`, `client_id` the document's HTTPS URL).
 * `client_id` — not `id` — is what the tokens and consents below reference.
 */
export const staffAuthOauthClients = pgTable(
  "staff_auth_oauth_clients",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    // Nullable although better-auth models it required: RFC 7591 dynamic
    // client registration admits a request without `client_name`, and the
    // register endpoint passes the missing field straight through.
    name: text("name"),
    icon: text("icon"),
    // RFC 7591 registration metadata the plugin keeps verbatim (json in the
    // 1.7 schema).
    metadata: jsonb("metadata"),
    clientId: text("client_id").notNull().unique(),
    clientSecret: text("client_secret"),
    // The better-auth 1.7 `oauthClient` columns: the plugin owns
    // every value (registration and discovery write them; nothing in
    // matchwire reads them); `redirect_uris` is the one the plugin models
    // required. This one names the form the client arrived in: null for an
    // RFC 7591 dynamic registration, "cimd" for a client resolved from its
    // Client ID Metadata Document — then `client_id` is the
    // document's HTTPS URL, `name` its `client_name`, and the plugin
    // refreshes the row from the document.
    clientDiscoveryId: text("client_discovery_id"),
    skipConsent: boolean("skip_consent"),
    enableEndSession: boolean("enable_end_session"),
    subjectType: text("subject_type"),
    // The DCR-registered scope allowlist — a better-auth-owned array; a
    // scope-less authorize request mints exactly this set.
    scopes: text("scopes").array(),
    clientCredentialsScopes: text("client_credentials_scopes").array().default(sql`'{}'::text[]`),
    uri: text("uri"),
    contacts: text("contacts").array(),
    tos: text("tos"),
    policy: text("policy"),
    softwareId: text("software_id"),
    softwareVersion: text("software_version"),
    softwareStatement: text("software_statement"),
    redirectUris: text("redirect_uris").array().notNull(),
    postLogoutRedirectUris: text("post_logout_redirect_uris").array(),
    backchannelLogoutUri: text("backchannel_logout_uri"),
    backchannelLogoutSessionRequired: boolean("backchannel_logout_session_required"),
    tokenEndpointAuthMethod: text("token_endpoint_auth_method"),
    applicationType: text("application_type"),
    jwks: text("jwks"),
    jwksUri: text("jwks_uri"),
    grantTypes: text("grant_types").array(),
    responseTypes: text("response_types").array(),
    requirePKCE: boolean("require_pkce"),
    dpopBoundAccessTokens: boolean("dpop_bound_access_tokens").default(false),
    referenceId: text("reference_id"),
    disabled: boolean("disabled").notNull().default(false),
    // SET NULL, deviating from better-auth's declared CASCADE: the registrant
    // link is provenance, not ownership — a client row registered while some
    // staff member's session happened to be present may later hold OTHER
    // members' tokens/consents (which cascade from THIS row via client_id),
    // so erasing the registrant must not destroy everyone else's connections.
    userId: uuid("user_id").references(() => staffAuthUsers.id, { onDelete: "set null" }),
    ...timestamps,
  },
  (table) => [index("staff_auth_oauth_clients_user_id_idx").on(table.userId)],
);

/**
 * Access tokens minted for one OAuth client acting for one staff member (the
 * refresh tokens live in their own table since better-auth 1.7). Always
 * person-bound: `user_id` is NOT NULL, so an unattributable token cannot
 * exist by construction.
 */
export const staffAuthOauthAccessTokens = pgTable(
  "staff_auth_oauth_access_tokens",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    clientId: text("client_id")
      .notNull()
      .references(() => staffAuthOauthClients.clientId, { onDelete: "cascade" }),
    // NOT NULL although better-auth models it optional: every token is minted
    // through the consent flow with a live staff session, so the
    // person-binding invariant is DB-enforced, not convention.
    userId: uuid("user_id")
      .notNull()
      .references(() => staffAuthUsers.id, { onDelete: "cascade" }),
    // The better-auth 1.7 `oauthAccessToken` columns: `token` is
    // the SHA-256 of the issued secret (the plugin's `storeTokens: "hashed"`;
    // `hashOAuthToken` in oauth-tokens.ts is the resolvers' twin of that
    // hasher), `session_id` records the session the grant ran under (a
    // sign-out deletes that row and leaves the token as it is; the resolvers
    // never gate on it, so neither a sign-out nor an expired-but-present
    // staff session ends the connection), `refresh_id` chains it to
    // the refresh token that minted it (the refresh row's deletion takes it
    // along). Nullable like the plugin models it: a JWT access token has no
    // stored secret.
    token: text("token").unique(),
    sessionId: uuid("session_id").references(() => staffAuthSessions.id, { onDelete: "set null" }),
    referenceId: text("reference_id"),
    authorizationCodeId: text("authorization_code_id"),
    resources: text("resources").array(),
    requestedUserInfoClaims: text("requested_user_info_claims").array(),
    refreshId: uuid("refresh_id").references(() => staffAuthOauthRefreshTokens.id, {
      onDelete: "cascade",
    }),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    revoked: timestamp("revoked", { withTimezone: true }),
    confirmation: jsonb("confirmation"),
    // better-auth-owned array (the 1.7 shape of the scope grant).
    scopes: text("scopes").array().notNull(),
    ...createdAtOnly,
  },
  (table) => [
    index("staff_auth_oauth_access_tokens_client_id_idx").on(table.clientId),
    index("staff_auth_oauth_access_tokens_user_id_idx").on(table.userId),
    index("staff_auth_oauth_access_tokens_session_id_idx").on(table.sessionId),
    index("staff_auth_oauth_access_tokens_authorization_code_id_idx").on(table.authorizationCodeId),
    index("staff_auth_oauth_access_tokens_refresh_id_idx").on(table.refreshId),
  ],
);

/**
 * A staff member's standing consent to one client: the scopes granted on the
 * consent screen (a denial writes no row). Dies with either the client or the
 * member.
 */
export const staffAuthOauthConsents = pgTable(
  "staff_auth_oauth_consents",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    clientId: text("client_id")
      .notNull()
      .references(() => staffAuthOauthClients.clientId, { onDelete: "cascade" }),
    userId: uuid("user_id")
      .notNull()
      .references(() => staffAuthUsers.id, { onDelete: "cascade" }),
    // better-auth-owned array (the 1.7 shape of the scope grant).
    scopes: text("scopes").array().notNull(),
    // The plugin keys a standing consent on `(client_id, user_id,
    // reference_id)` and updates it in place, so one row per pair is the
    // 1.7 shape; a denial writes nothing (there is no `consent_given`).
    referenceId: text("reference_id"),
    resources: text("resources").array(),
    requestedUserInfoClaims: text("requested_user_info_claims").array(),
    ...timestamps,
  },
  (table) => [
    index("staff_auth_oauth_consents_client_id_idx").on(table.clientId),
    index("staff_auth_oauth_consents_user_id_idx").on(table.userId),
  ],
);

/**
 * Protected resources the staff member realm's authorization server issues tokens
 * for (better-auth 1.7 `oauthResource`): exactly one row per realm —
 * the canonical MCP URL — seeded by the plugin at init (`insertOnly`), never
 * written by matchwire. No person data.
 */
export const staffAuthOauthResources = pgTable("staff_auth_oauth_resources", {
  id: uuid("id").primaryKey().defaultRandom(),
  identifier: text("identifier").notNull().unique(),
  name: text("name").notNull(),
  accessTokenTtl: integer("access_token_ttl"),
  refreshTokenTtl: integer("refresh_token_ttl"),
  signingAlgorithm: text("signing_algorithm"),
  signingKeyId: text("signing_key_id"),
  allowedScopes: text("allowed_scopes").array(),
  customClaims: jsonb("custom_claims"),
  dpopBoundAccessTokensRequired: boolean("dpop_bound_access_tokens_required")
    .notNull()
    .default(false),
  disabled: boolean("disabled").notNull().default(false),
  policyVersion: integer("policy_version").notNull().default(1),
  metadata: jsonb("metadata"),
  ...timestamps,
});

/**
 * The client ↔ resource link table (better-auth 1.7 `oauthClientResource`). Authoritative only
 * under `enforcePerClientResources: true`, which
 * both realms leave OFF (one resource per realm makes the link a tautology);
 * the plugin still writes a row per dynamic registration. No person data.
 */
export const staffAuthOauthClientResources = pgTable(
  "staff_auth_oauth_client_resources",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    clientId: text("client_id")
      .notNull()
      .references(() => staffAuthOauthClients.clientId, { onDelete: "cascade" }),
    resourceId: text("resource_id")
      .notNull()
      .references(() => staffAuthOauthResources.identifier, { onDelete: "cascade" }),
    metadata: jsonb("metadata"),
    ...createdAtOnly,
  },
  (table) => [
    uniqueIndex("staff_auth_oauth_client_resources_client_resource_unique").on(
      table.clientId,
      table.resourceId,
    ),
    index("staff_auth_oauth_client_resources_resource_id_idx").on(table.resourceId),
  ],
);

/**
 * Refresh tokens minted with `offline_access` for one OAuth client acting
 * for one staff member (better-auth 1.7 `oauthRefreshToken`) — their own
 * table now, one row per rotation. `token` is the SHA-256 of the issued
 * secret. Person-bound like the access tokens: `user_id` is NOT NULL (better-
 * auth models it required here too), so the erasure CASCADE and member
 * removal reach every row through the one user FK. A refresh token outlives
 * the session that issued it (`session_id` SET NULL), which is what keeps an
 * MCP connection alive across sign-out and the staff realm's 12-hour
 * absolute session.
 */
export const staffAuthOauthRefreshTokens = pgTable(
  "staff_auth_oauth_refresh_tokens",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    token: text("token").notNull().unique(),
    clientId: text("client_id")
      .notNull()
      .references(() => staffAuthOauthClients.clientId, { onDelete: "cascade" }),
    sessionId: uuid("session_id").references(() => staffAuthSessions.id, { onDelete: "set null" }),
    userId: uuid("user_id")
      .notNull()
      .references(() => staffAuthUsers.id, { onDelete: "cascade" }),
    referenceId: text("reference_id"),
    authorizationCodeId: text("authorization_code_id"),
    resources: text("resources").array(),
    requestedUserInfoClaims: text("requested_user_info_claims").array(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    revoked: timestamp("revoked", { withTimezone: true }),
    rotatedAt: timestamp("rotated_at", { withTimezone: true }),
    rotationReplayResponse: text("rotation_replay_response"),
    rotationReplayExpiresAt: timestamp("rotation_replay_expires_at", { withTimezone: true }),
    authTime: timestamp("auth_time", { withTimezone: true }),
    confirmation: jsonb("confirmation"),
    // better-auth-owned array (the 1.7 shape of the scope grant).
    scopes: text("scopes").array().notNull(),
  },
  (table) => [
    index("staff_auth_oauth_refresh_tokens_client_id_idx").on(table.clientId),
    index("staff_auth_oauth_refresh_tokens_session_id_idx").on(table.sessionId),
    index("staff_auth_oauth_refresh_tokens_user_id_idx").on(table.userId),
    index("staff_auth_oauth_refresh_tokens_authorization_code_id_idx").on(
      table.authorizationCodeId,
    ),
  ],
);

/**
 * Single-use `private_key_jwt` client-assertion ids (better-auth 1.7
 * `oauthClientAssertion`): the plugin passes the id — a digest of
 * the per-client `jti` — so the primary key is text, the one place the
 * realm's uuid id generation is bypassed. The plugin uses the row to refuse
 * a second use of the same assertion. ADR-0098 says why both realms accept
 * the method and when the row is deleted. No person data.
 */
export const staffAuthOauthClientAssertions = pgTable("staff_auth_oauth_client_assertions", {
  id: text("id").primaryKey(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
});

/**
 * sso plugin table (organization IdPs — OIDC or SAML, exactly one of
 * `oidc_config`/`saml_config` per row). Property names are the plugin's.
 * Rows are written only by the server-side admin registration path — the
 * plugin's own management HTTP endpoints are disabled. `oidc_config` JSON
 * carries the client secret: never index it, never surface it in list reads.
 */
export const staffAuthSsoProviders = pgTable(
  "staff_auth_sso_providers",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    issuer: text("issuer").notNull(),
    domain: text("domain").notNull(),
    oidcConfig: text("oidc_config"),
    samlConfig: text("saml_config"),
    // Registrant reference, audit-only: the organization's IdP outlives the staff
    // account that registered it.
    userId: uuid("user_id").references(() => staffAuthUsers.id, { onDelete: "set null" }),
    providerId: text("provider_id").notNull().unique(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    ...createdAtOnly,
  },
  (table) => [
    // One IdP per domain within an organization; two organizations MAY
    // register the same domain. A provider signs in the staff of its own
    // organization only, and the sign-in page sends an address to the
    // provider of its own organization; an address that belongs to none of
    // them goes to the OLDEST provider (created_at, id), so the choice stays
    // deterministic (ADR-0098). Domain-ownership verification is a future
    // concern.
    unique("staff_auth_sso_providers_organization_id_domain_unique").on(
      table.organizationId,
      table.domain,
    ),
    index("staff_auth_sso_providers_domain_idx").on(table.domain),
    index("staff_auth_sso_providers_user_id_idx").on(table.userId),
  ],
);

/**
 * Staff-account invitations are one of the two account-issuance paths
 * (plus `bootstrap-admin`); the other is JIT provisioning through a
 * organization's verified IdP (`staff_auth_sso_providers`). `token_hash` is the
 * sha256 the acceptance lookup matches; `token_sealed` keeps the same token
 * sealed (AES-256-GCM under a key derived from the staff realm's secret,
 * ADR-0245) so an admin can copy the SAME invitation URL for as long as the
 * invitation is valid — NULL when the row was written without a sealer or
 * once accepted. Acceptance resolves the person, grants the membership, and
 * consumes the row. Writes go through the `@matchwire/db` choke points
 * `createStaffInvitation` / `acceptStaffInvitation` — never insert directly.
 */
export const orgStaffInvitations = pgTable(
  "org_staff_invitations",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    email: text("email").notNull(),
    role: text("role").$type<OrgMemberRole>().notNull(),
    tokenHash: text("token_hash").notNull().unique(),
    /**
     * The token sealed for the admin's "copy invitation URL" (ADR-0245):
     * `v1.<iv>.<ciphertext>.<tag>`, base64url, AES-256-GCM under an
     * HKDF-derived key the web tier hands the choke. NULL = not copyable
     * (written without a sealer, or accepted).
     */
    tokenSealed: text("token_sealed"),
    invitedByPersonId: uuid("invited_by_person_id")
      .notNull()
      .references(() => persons.id, { onDelete: "cascade" }),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    acceptedAt: timestamp("accepted_at", { withTimezone: true }),
    ...timestamps,
  },
  (table) => [
    index("org_staff_invitations_organization_id_idx").on(table.organizationId),
    // One PENDING invitation per (organization, email): a second one would
    // hand the invitee two live URLs with possibly different roles, and the
    // one they open decides the seat. The email is stored normalized
    // (`staffEmailSchema`: trim + lowercase), so no `lower()` is needed.
    // `createStaffInvitation` refuses before writing; the index catches the
    // check-then-insert race.
    uniqueIndex("org_staff_invitations_pending_email_unique")
      .on(table.organizationId, table.email)
      .where(sql`${table.acceptedAt} IS NULL`),
    // ADR-0153 keystone backstop.
    check("org_staff_invitations_email_length_check", sql`char_length(${table.email}) <= 254`),
  ],
);

/**
 * Pending self-serve org signups (ADR-0120): the verification-pending
 * ledger the `/org/signup` application writes. DELIBERATELY holds no
 * credential material and no FK — nothing exists yet: the organization,
 * person, membership, and staff account are issued in ONE transaction only
 * when the emailed token is consumed (`completeOrgSignup`). Tokens are
 * handed out once in plaintext and stored sha256-only (the Bearer key
 * posture). Rows are transient pre-account PII —
 * mutable and time-limited, NOT capture: the daily `org:signup_purge` cron
 * DELETEs expired-unconsumed and consumed rows, and the `deletePerson`
 * sweep clears rows addressed to an erased person's email.
 */
export const orgSignupRequests = pgTable(
  "org_signup_requests",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyName: text("company_name").notNull(),
    founderName: text("founder_name").notNull(),
    /** Normalized lowercase — the founder's future staff login identity. */
    email: text("email").notNull(),
    /** Locale the verification mail renders in (the completion page renders in the request locale). */
    locale: text("locale").notNull(),
    tokenHash: text("token_hash").notNull().unique(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    consumedAt: timestamp("consumed_at", { withTimezone: true }),
    ...timestamps,
  },
  (table) => [
    // One ACTIVE application per email: a re-submission replaces the
    // pending row in place (new token, new expiry) instead of stacking.
    uniqueIndex("org_signup_requests_active_email_unique")
      .on(table.email)
      .where(sql`${table.consumedAt} IS NULL`),
    // ADR-0153 keystone backstops (254 = EMAIL_MAX_LENGTH, 35 = BCP 47).
    check("org_signup_requests_email_length_check", sql`char_length(${table.email}) <= 254`),
    check("org_signup_requests_locale_length_check", sql`char_length(${table.locale}) <= 35`),
  ],
);

/**
 * In-flight phone verification — the ONE place an unverified
 * number may exist (`persons.phone` only ever holds verified values, D-008).
 * One ACTIVE request per person (partial unique); a re-start replaces the
 * pending row in place (new code, new expiry) instead of stacking. Codes are
 * stored as sha256(`${id}:${code}`) only — the plaintext code never lands
 * (ADR-0213: generation, expiry and attempt caps belong to this feature).
 * Consumed/expired rows are transient pre-verification PII, deleted by the
 * daily purge (`purgeExpiredPhoneVerifications`) — the ADR-0114 capture
 * carve-out, same as `org_signup_requests`.
 */
export const phoneVerificationRequests = pgTable(
  "phone_verification_requests",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    personId: uuid("person_id")
      .notNull()
      .references(() => persons.id, { onDelete: "cascade" }),
    /** E.164 destination the code was sent to — becomes `persons.phone` on consume. */
    phone: text("phone").notNull(),
    /** sha256(`${id}:${code}`) hex — binding the code to the row id kills replay across requests. */
    codeHash: text("code_hash").notNull(),
    /** The entry lane's purpose declaration (D-012), applied to `persons.phone_contact_use` on consume. */
    contactUse: boolean("contact_use").notNull(),
    /** Failed code entries against this request; the cap makes the request dead, not the code guessable. */
    attemptCount: integer("attempt_count").notNull().default(0),
    /** Completed resends; the cap sends the person back to the input stage. */
    resendCount: integer("resend_count").notNull().default(0),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    consumedAt: timestamp("consumed_at", { withTimezone: true }),
    ...timestamps,
  },
  (table) => [
    // One ACTIVE verification per person: a re-start replaces the pending
    // row in place instead of stacking (the org_signup_requests shape).
    uniqueIndex("phone_verification_requests_active_person_unique")
      .on(table.personId)
      .where(sql`${table.consumedAt} IS NULL`),
    // ADR-0153 keystone backstops: 16 = "+" + 15 E.164 digits, 64 = sha256 hex.
    check("phone_verification_requests_phone_length_check", sql`char_length(${table.phone}) <= 16`),
    check(
      "phone_verification_requests_code_hash_length_check",
      sql`char_length(${table.codeHash}) <= 64`,
    ),
  ],
);

// Keep imported and user-added occupations together. References use the stable ID so a
// translation or display name can change without rewriting every profile.

/**
 * Locales the vocabulary carries (ADR-0102: EN canonical + self-built ja /
 * zh-Hans / zh-Hant). The vocabulary's canon is `SUPPORTED_LOCALES` in
 * `@matchwire/schema` (ADR-0099); this alias only derives from it, so the
 * two sets cannot drift apart.
 */
export type OccupationLocale = SupportedLocale;

/**
 * Record the model with each embedding. Similarity comparisons are meaningful only within
 * one model's vector space.
 */
export const occupations = pgTable(
  "occupations",
  {
    /** The number every contract and predicate references; the same for ESCO rows and user-added rows. */
    id: uuid("id").primaryKey().defaultRandom(),
    /**
     * ESCO occupation URI (e.g. http://data.europa.eu/esco/occupation/<uuid>) for the default dictionary's
     * rows; NULL for a row a person added. The import upserts on it.
     */
    escoUri: text("esco_uri"),
    /** Display name, English. ESCO preferred label, or the typed word until the tidy rewrites it once. */
    nameEn: text("name_en").notNull(),
    /** Display name, Japanese (same rule as `name_en`). */
    nameJa: text("name_ja").notNull(),
    /** Display name, Simplified Chinese (same rule as `name_en`). */
    nameZhHans: text("name_zh_hans").notNull(),
    /** Display name, Traditional Chinese (same rule as `name_en`). */
    nameZhHant: text("name_zh_hant").notNull(),
    /** Embedding material: ESCO's English description, or the description the tidy writes; NULL until then. */
    description: text("description"),
    /** Embedding material: ESCO's English alternate labels (never rows of their own); empty for user-added rows. */
    altLabels: text("alt_labels").array().notNull().default(sql`'{}'::text[]`),
    /**
     * The one embedding of the row's document. NULL means "no embedding for the current material" — a keyless
     * deployment, a failed call, or material that changed since; `reembedOccupations` fills it. Never indexed
     * while NULL (pgvector skips NULLs).
     */
    embedding: vector("embedding", { dimensions: EMBEDDING_DIMENSIONS }),
    /** The embedder that produced `embedding` (the rag `EMBEDDING_MODEL`); NULL exactly when `embedding` is. */
    embeddingModel: text("embedding_model"),
    /** The vector width `embedding` was produced at; NULL exactly when `embedding` is. */
    embeddingDims: integer("embedding_dims"),
    /**
     * The "tidied" mark: set by the import for ESCO rows and once, ever, by the nightly tidy for a user-added
     * row; no job clears it. Only rows with the mark enter other people's suggestions.
     */
    normalizedAt: timestamp("normalized_at", { withTimezone: true }),
    /** The tidy's verdict that the typed word is not an occupation; such a row stays out of suggestions. */
    notAnOccupation: boolean("not_an_occupation").notNull().default(false),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    unique("occupations_esco_uri_unique").on(table.escoUri),
    // Nearest-neighbour search walks ONE partial HNSW index whose predicate IS
    // the suggestibility rule (`suggestibleOccupations()` in occupations.ts,
    // same spelling): an untidied or rejected row is outside the graph, so the
    // exclusion is the index's definition rather than a post-filter that
    // `hnsw.max_scan_tuples` could silently drop (ADR-0191's reasoning).
    index("occupations_embedding_idx")
      .using("hnsw", table.embedding.op("vector_cosine_ops"))
      .where(sql`${table.normalizedAt} IS NOT NULL AND NOT ${table.notAnOccupation}`),
    // Display-name exact match (the pinned first hit) and the registration
    // fold read the SQL twin of `normalizeOccupationQuery` (0222).
    index("occupations_name_en_key_idx").on(sql`mw_normalize_occupation(${table.nameEn})`),
    index("occupations_name_ja_key_idx").on(sql`mw_normalize_occupation(${table.nameJa})`),
    index("occupations_name_zh_hans_key_idx").on(sql`mw_normalize_occupation(${table.nameZhHans})`),
    index("occupations_name_zh_hant_key_idx").on(sql`mw_normalize_occupation(${table.nameZhHant})`),
    check(
      "occupations_embedding_record_check",
      sql`(${table.embedding} IS NULL AND ${table.embeddingModel} IS NULL AND ${table.embeddingDims} IS NULL) OR (${table.embedding} IS NOT NULL AND ${table.embeddingModel} IS NOT NULL AND ${table.embeddingDims} IS NOT NULL)`,
    ),
    // "Not an occupation" is a tidy verdict, so it implies the tidied mark.
    check(
      "occupations_not_an_occupation_marked_check",
      sql`NOT ${table.notAnOccupation} OR ${table.normalizedAt} IS NOT NULL`,
    ),
  ],
);

/**
 * The near-duplicate merge's ledger (ADR-0237 Decision 5): one row
 * per fold the nightly judgement performed — which user-added row
 * (`from_id`) folded into which older one (`into_id`), at what cosine
 * similarity under which embedder, how many persons' desired occupations and
 * postings' occupations were repointed, and the four display names the folded
 * row had (`from_names`) — the minimum a maintainer needs to recreate the row
 * and repoint the references back by hand; nobody approves a fold and nothing
 * undoes one automatically. No foreign keys on purpose: `from_id` names a row
 * the same transaction deleted, and `into_id` may later leave through the
 * sweep or another fold — the ledger must still read then. No secondary
 * index: the readers are a maintainer's ad hoc SQL over a table that grows by
 * a few rows a night. Global collector data (no organization, no person);
 * written only by `mergeOccupationPair` in `occupations.ts` (choke-write
 * registered).
 */
export const occupationMerges = pgTable("occupation_merges", {
  id: uuid("id").primaryKey().defaultRandom(),
  /** The row that disappeared (a row a typed word became); no FK — it is gone by commit. */
  fromId: uuid("from_id").notNull(),
  /** The row that survived; no FK — a later sweep or fold may remove it, and the ledger outlives it. */
  intoId: uuid("into_id").notNull(),
  /** The cosine similarity the judgement measured (at or above `OCCUPATION_MERGE_THRESHOLD`). */
  similarity: doublePrecision("similarity").notNull(),
  /** The embedder whose vectors the similarity was measured on — cosines across embedders are not comparable. */
  embeddingModel: text("embedding_model").notNull(),
  /** The folded row's four display names at the moment it folded — the snapshot a manual undo recreates. */
  fromNames: jsonb("from_names").$type<OccupationDisplayNames>().notNull(),
  /** `persons` rows whose desired occupations were repointed (the repoint's count). */
  persons: integer("persons").notNull(),
  /** `jobs` rows whose occupations were repointed (the repoint's count). */
  jobs: integer("jobs").notNull(),
  mergedAt: timestamp("merged_at", { withTimezone: true }).defaultNow().notNull(),
});

/**
 * Harvested skill-term aggregate (ADR-0155): every distinct normalized skill
 * name seen on candidate profiles, with how many persons currently state it.
 * Global collector data — deliberately NO person/organization columns (the
 * table stores the term and its census, never who typed it), no curation, no
 * auto-promotion; the typeahead exposes a row only at
 * `person_count >= TERM_SUGGESTION_MIN_PERSON_COUNT`. `display` keeps the
 * FIRST observed verbatim spelling; `person_count` is a containment census
 * over `persons_skill_names_idx`, recounted inside every write that adds the
 * name to a profile or removes it, an erasure included. A name nobody states
 * has no row. Writes go through the ONE choke point `recountPersonTerms`
 * (`term-aggregates.ts`, choke-write registered).
 */
export const skillTerms = pgTable(
  "skill_terms",
  {
    /** `mw_normalize_skill_term(display)` — the aggregate identity (flat key). */
    normalized: text("normalized").primaryKey(),
    /** Verbatim spelling at FIRST observation — representative, never updated by a recount. */
    display: text("display").notNull(),
    /** Persons currently stating this normalized skill (census, not a counter). */
    personCount: integer("person_count").notNull().default(0),
  },
  (table) => [
    index("skill_terms_normalized_trgm_idx").using("gin", sql`${table.normalized} gin_trgm_ops`),
  ],
);

/**
 * Harvested company-name aggregate (ADR-0155): the `skill_terms` pattern over
 * `work[].name` — same structure, same k-threshold, same fold
 * (`mw_normalize_skill_term` by reference), censused against
 * `persons_company_names_idx`. Writes go through the ONE choke point
 * `recountPersonTerms` (`term-aggregates.ts`, choke-write registered).
 */
export const companyTerms = pgTable(
  "company_terms",
  {
    /** `mw_normalize_skill_term(display)` — the aggregate identity (flat key). */
    normalized: text("normalized").primaryKey(),
    /** Verbatim spelling at FIRST observation — representative, never updated by a recount. */
    display: text("display").notNull(),
    /** Persons currently stating this normalized company name (census, not a counter). */
    personCount: integer("person_count").notNull().default(0),
  },
  (table) => [
    index("company_terms_normalized_trgm_idx").using("gin", sql`${table.normalized} gin_trgm_ops`),
  ],
);

/**
 * Harvested certificate-name aggregate (ADR-0155): the `skill_terms` pattern
 * over `certificates[].name` — same structure, same k-threshold, same fold
 * (`mw_normalize_skill_term` by reference), censused against
 * `persons_certificate_names_idx`. Writes go through the ONE choke point
 * `recountPersonTerms` (`term-aggregates.ts`, choke-write registered).
 */
export const certTerms = pgTable(
  "cert_terms",
  {
    /** `mw_normalize_skill_term(display)` — the aggregate identity (flat key). */
    normalized: text("normalized").primaryKey(),
    /** Verbatim spelling at FIRST observation — representative, never updated by a recount. */
    display: text("display").notNull(),
    /** Persons currently stating this normalized certificate name (census, not a counter). */
    personCount: integer("person_count").notNull().default(0),
  },
  (table) => [
    index("cert_terms_normalized_trgm_idx").using("gin", sql`${table.normalized} gin_trgm_ops`),
  ],
);

/**
 * Public-job skill vocabulary (ADR-0242): every distinct normalized skill
 * name that a PUBLISHED posting (`jobs.published_at IS NOT NULL`, whether or
 * not the job still recruits) lists in `skills` or
 * `skillRequirements[].name`, with how many published postings list it now.
 * The `skill_terms` shape over the job side — same fold
 * (`mw_normalize_skill_term` by reference), no person/organization columns
 * by structure — but NO k-threshold: public postings are public information,
 * so one posting's term is already a candidate. `display` keeps the FIRST
 * observed verbatim spelling; `job_count` is a containment census over
 * `jobs_skill_names_idx`, recounted under the vocabulary's one advisory lock
 * inside the publish, unpublish and published-save transactions
 * (`recountJobSkillTerms`, one statement for every name the posting listed)
 * and rebuilt from a full jobs walk under the same lock
 * (`rebuildJobSkillTerms`) — both in `term-aggregates.ts`, choke-write
 * registered. A term no published posting lists anymore is DELETED. The
 * table holds every word the search band may offer, and the two reads leave
 * out a word that only jobs on hold, filled or closed list.
 */
export const jobSkillTerms = pgTable(
  "job_skill_terms",
  {
    /** `mw_normalize_skill_term(display)` — the vocabulary identity (flat key). */
    normalized: text("normalized").primaryKey(),
    /**
     * Verbatim spelling at FIRST observation — representative, never updated
     * by a recount; a row the backfill or rebuild CREATES takes the most
     * common spelling of that walk instead.
     */
    display: text("display").notNull(),
    /** Published postings currently listing this normalized skill (census, not a counter). */
    jobCount: integer("job_count").notNull().default(0),
  },
  (table) => [
    index("job_skill_terms_normalized_trgm_idx").using(
      "gin",
      sql`${table.normalized} gin_trgm_ops`,
    ),
  ],
);

export type Person = typeof persons.$inferSelect;

export type NewChunk = typeof chunks.$inferInsert;
export type Impression = typeof impressions.$inferSelect;
export type Interest = typeof interests.$inferSelect;
export type AvailabilitySignal = typeof availabilitySignals.$inferSelect;
export type MatchOutcome = typeof matchOutcomes.$inferSelect;
export type NotificationDelivery = typeof notificationDeliveries.$inferSelect;
export type PersonWebhookEndpoint = typeof personWebhookEndpoints.$inferSelect;
export type PersonWebhookDeliveryRow = typeof personWebhookDeliveries.$inferSelect;
export type EmailDeliveryRow = typeof emailDeliveries.$inferSelect;
export type PushSubscriptionRow = typeof pushSubscriptions.$inferSelect;
export type PushDeliveryRow = typeof pushDeliveries.$inferSelect;
export type SmsDeliveryRow = typeof smsDeliveries.$inferSelect;
export type Thread = typeof threads.$inferSelect;
export type ThreadTopic = typeof threadTopics.$inferSelect;
export type Message = typeof messages.$inferSelect;
export type ThreadWorkstate = typeof threadWorkstates.$inferSelect;
export type MaterialRequestRow = typeof materialRequests.$inferSelect;
export type TalentPool = typeof talentPools.$inferSelect;
export type TalentPoolMember = typeof talentPoolMembers.$inferSelect;
export type CandidateEvaluationRow = typeof candidateEvaluations.$inferSelect;
export type EvaluationRequestRow = typeof evaluationRequests.$inferSelect;
export type EvaluationRequestItemRow = typeof evaluationRequestItems.$inferSelect;
export type Requisition = typeof requisitions.$inferSelect;
export type CandidacyRow = typeof candidacies.$inferSelect;
export type CandidacyTransition = typeof candidacyTransitions.$inferSelect;
export type InterviewSlot = typeof interviewSlots.$inferSelect;

export type CandidateStandingDelegation = typeof candidateStandingDelegations.$inferSelect;
export type CandidatePrivateCondition = typeof candidatePrivateConditions.$inferSelect;
export type JobCondition = typeof jobConditions.$inferSelect;
export type ProfileImportSource = typeof profileImportSources.$inferSelect;
export type OrganizationImportSource = typeof organizationImportSources.$inferSelect;
export type OrganizationSourceConnection = typeof organizationSourceConnections.$inferSelect;
export type PersonCalendarConnection = typeof personCalendarConnections.$inferSelect;
export type CandidateRefusal = typeof candidateRefusals.$inferSelect;
/** One negative answer to the suggestion lane: the pair the person declined to bind. */
export type CandidateRefusalSuggestionDismissal =
  typeof candidateRefusalSuggestionDismissals.$inferSelect;
export type OrganizationKnownName = typeof organizationKnownNames.$inferSelect;
export type MatchDecline = typeof matchDeclines.$inferSelect;
export type CandidacyDecisionRecordRow = typeof candidacyDecisionRecords.$inferSelect;
export type NewMatchRanking = typeof matchRankings.$inferInsert;

export type SuggestionDismissal = typeof suggestionDismissals.$inferSelect;
export type EmploymentRow = typeof employments.$inferSelect;

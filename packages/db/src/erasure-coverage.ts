import { is } from "drizzle-orm";
import { getTableConfig, PgTable } from "drizzle-orm/pg-core";
import { listSchemaTables, qualifiedTableName } from "./schema-tables";
import * as schema from "./schema";

/**
 * DB-free erasure coverage check required by ADR-0092 — a coverage gate
 * over the `src/schema.ts` table inventory applied to the deletion right:
 * every table exported from `src/schema.ts` must be classified in
 * {@link PERSON_ERASURE_CLASSIFICATION} with one of the six locked postures,
 * and the classification is cross-checked against the generated
 * `drizzle/*.sql` migrations (declared CASCADE / SET NULL FKs must exist;
 * survivor tables must have NO FK to `persons`). The unit test runs this on
 * every PR (`pnpm test`), so "new person-touching table without an erasure
 * posture" is unmergeable — erasure completeness is structural, not
 * archaeological. The behavioral counterpart is the full-fixture sweep in
 * `erase-person.integration.test.ts` (ADR-0056).
 */

const ERASURE_POSTURES = [
  /** `persons` itself — the identity root the sweep deletes last. */
  "identity_root",
  /** FK ON DELETE CASCADE carries the erasure (directly to `persons`, or transitively via another `erased_cascade` table). */
  "erased_cascade",
  /** FK ON DELETE SET NULL: the reference clears, the row survives. */
  "erased_set_null",
  /** No FK — deleted explicitly by the `deletePerson` sweep (such as `chunks`, via polymorphic `owner_type='person'`). */
  "erased_in_sweep",
  /** References a person only via opaque token column(s), no `persons` FK; survives erasure unlinkably (ADR-0064 posture). */
  "pseudonymous_survivor",
  /** No person reference at all. */
  "no_person_data",
] as const;

export type ErasurePosture = (typeof ERASURE_POSTURES)[number];

/**
 * Which ACCOUNT an erased row belongs to — the second axis of the
 * classification (ADR-0219). A person is service-global and may hold a
 * candidate account and organization seats at once; closing ONE of them
 * (`deleteCandidateAccount`) must sweep exactly the rows that account
 * stands on and leave the person, and the other account, standing. The
 * value names the row's side; the sweep derives its range from it, so a
 * newly classified table is swept the moment it is declared.
 */
const ERASURE_ACCOUNTS = [
  /** Rows the person stands on AS A CANDIDATE (profile, matching, applications, the candidate login): swept when the candidate account closes. */
  "candidate",
  /** Rows the person stands on AS ORGANIZATION STAFF (seats, the staff login, employer credentials): untouched by a candidate close; die with the seat or the person. */
  "staff",
  /** Person-level settings and egress either account uses (notification preferences, devices, calendars): die only with the person. */
  "person",
  /**
   * Conversation rows whose side is decided PER ROW by the thread
   * participant role (`messages`, `thread_participants`, and what hangs
   * off a message): the candidate close sweeps the candidate-role rows
   * through the messaging module's own verb, never by table.
   */
  "thread_role",
] as const;

export type ErasureAccount = (typeof ERASURE_ACCOUNTS)[number];

/** An FK edge that carries erasure (declared, then verified in the migrations SQL). */
interface ErasureFk {
  column: string;
  /**
   * FK target table (default `persons`). A non-`persons` target must itself
   * be classified `erased_cascade`, so the CASCADE chain provably reaches
   * `persons` (e.g. `interview_slots.candidacy_id` → `candidacies`).
   */
  references?: string;
  /**
   * Per-FK ON DELETE override (default: the posture's — `erased_cascade` →
   * `cascade`, `erased_set_null` → `set null`). For the one mixed shape: a
   * row that dies with its subject via CASCADE while a secondary person
   * reference merely clears (e.g. `interview_slots.confirmed_by_person_id`,
   * the row follows the candidacy, while the confirmer axis SET NULLs).
   */
  onDelete?: "cascade" | "set null";
  /**
   * `erased_set_null` tables only: the account whose close clears this
   * reference (default: the table's `account`). For a row that holds two
   * sides' hands — `agreements.person_id` is the candidate's, cleared by the
   * candidate account's close, while `recorded_by_person_id` is a staff hand
   * the candidate close must leave standing.
   */
  account?: ErasureAccount;
}

export interface ErasureClassification {
  posture: ErasurePosture;
  /**
   * Erased postures only (`erased_cascade` / `erased_set_null` /
   * `erased_in_sweep`): which account the row belongs to — see
   * {@link ErasureAccount}. A transitive CASCADE child must declare its
   * target's account (the chain is one side). Survivors, no-person tables
   * and the identity root declare none.
   */
  account?: ErasureAccount;
  /**
   * The table's person-referencing column(s). Every column matching
   * {@link PERSON_REFERENCE_COLUMN_PATTERN} MUST be declared here — an
   * undeclared person-referencing column on a classified table fails the
   * coverage test, so a new column cannot escape classification either.
   * Columns that reference a person without matching the pattern (e.g. the
   * polymorphic `chunks.owner_id`, `impressions.item_ref`) are declared for
   * honesty even though the detector cannot find them.
   */
  personColumns: readonly string[];
  /**
   * `erased_cascade` / `erased_set_null` only: the FK edge(s) that carry the
   * erasure, cross-checked against `drizzle/*.sql`.
   */
  erasureFks?: readonly ErasureFk[];
}

/**
 * Columns that look like a person reference: `person_id`-style FK columns
 * (including `person_id_a/_b` and `*_person_id`), opaque `*_token` and bare
 * `token` columns (the capture layer's person handles, the auth sessions'
 * and the 1.7 OAuth tables' secrets), and `email`-style columns
 * (`email`, `invitee_email`, … — but not `email_verified`), the indirect
 * person reference that the `deletePerson` sweep chases. `_ref$` is
 * deliberately NOT detected: most `*_ref` columns are structurally
 * non-person (AI artifacts, digests, external issuers), so `_ref` columns
 * that CAN hold a person are declared in `personColumns` for honesty
 * instead (e.g. `impressions.item_ref`, `notification_deliveries.subject_ref`).
 */
const PERSON_REFERENCE_COLUMN_PATTERN = /(^|_)person_id(_[ab])?$|(^|_)token$|(^|_)email$/;

/**
 * The exhaustive erasure classification required by ADR-0092: every table in
 * `src/schema.ts`, by qualified name, mapped to its posture. A new table
 * must be added here — with its posture argued in review — before it can
 * merge; the coverage test diffs this map against `listSchemaTables()`.
 */
export const PERSON_ERASURE_CLASSIFICATION: Record<string, ErasureClassification> = {
  availability_signals: { posture: "pseudonymous_survivor", personColumns: ["person_token"] },
  // The candidate's availability is person-owned, erasable, and never capture; it dies with its person.
  availability_slots: {
    posture: "erased_cascade",
    account: "candidate",
    personColumns: ["person_id"],
    erasureFks: [{ column: "person_id" }],
  },
  // Delegation is a person-owned, erasable standing preference with the same posture as subscriptions; it dies
  // with its person.
  candidate_standing_delegations: {
    posture: "erased_cascade",
    account: "candidate",
    personColumns: ["person_id"],
    erasureFks: [{ column: "person_id" }],
  },
  // The consent to reply assistance is a person-owned, erasable preference with the delegation's posture;
  // the rows, stopped ones included, die with their person (ADR-0281).
  reply_assist_consents: {
    posture: "erased_cascade",
    account: "candidate",
    personColumns: ["person_id"],
    erasureFks: [{ column: "person_id" }],
  },
  // The private condition rows are a person-owned, erasable screening preference; PII-bearing free
  // text, so nothing survives — the rows die with their person.
  candidate_private_conditions: {
    posture: "erased_cascade",
    account: "candidate",
    personColumns: ["person_id"],
    erasureFks: [{ column: "person_id" }],
  },
  // The compile residues carry the same person-written fragments (PII-bearing free text) — the promotion
  // pipeline's raw material dies with its person, exactly like the rows it came from.
  condition_compile_residues: {
    posture: "erased_cascade",
    account: "candidate",
    personColumns: ["person_id"],
    erasureFks: [{ column: "person_id" }],
  },
  // Company exclusions (ADR-0137) are a
  // person-owned, erasable preference — a preference dies with its owner
  // (ADR-0068's reasoning).
  candidate_refusals: {
    posture: "erased_cascade",
    account: "candidate",
    personColumns: ["person_id"],
    erasureFks: [{ column: "person_id" }],
  },
  // Rejecting a suggested organization is the same
  // person-owned, erasable preference (the suggestion_dismissals posture);
  // dies with the person.
  candidate_refusal_suggestion_dismissals: {
    posture: "erased_cascade",
    account: "candidate",
    personColumns: ["person_id"],
    erasureFks: [{ column: "person_id" }],
  },
  // Reasoned decline suppressions (ADR-0137) die with the declined person;
  // the deciding/releasing STAFF axes merely clear on that person's own
  // erasure (the interview_slots.confirmed_by_person_id mixed shape).
  // decided_by/released_by escape the column-name detector, declared for honesty.
  match_declines: {
    posture: "erased_cascade",
    account: "candidate",
    personColumns: ["person_id", "decided_by", "released_by"],
    erasureFks: [
      { column: "person_id" },
      { column: "decided_by", onDelete: "set null" },
      { column: "released_by", onDelete: "set null" },
    ],
  },
  // A drawn match card is the person's own decision state on a pair
  // — the match_declines posture: dies with the person (`person_id` CASCADEs);
  // the exposure survives it as the pseudonymous impressions row.
  match_cards: {
    posture: "erased_cascade",
    account: "candidate",
    personColumns: ["person_id"],
    erasureFks: [{ column: "person_id" }],
  },
  // Precomputed ranking rows are derived material, not capture: a
  // real `person_id` FK CASCADE, because the job→person rows' stored snippets
  // are resume-derived text (the job_fit_reports posture) — so the whole row,
  // in BOTH directions, dies with the person.
  match_rankings: {
    posture: "erased_cascade",
    account: "candidate",
    personColumns: ["person_id"],
    erasureFks: [{ column: "person_id" }],
  },
  // The coordinator's slot-answer attribution is append-only capture with
  // humans as tokens only; survives erasure pseudonymously.
  delegation_consumptions: {
    posture: "pseudonymous_survivor",
    personColumns: ["person_token"],
  },
  candidacies: {
    posture: "erased_cascade",
    account: "candidate",
    personColumns: ["person_id"],
    erasureFks: [{ column: "person_id" }],
  },
  candidacy_transitions: {
    posture: "pseudonymous_survivor",
    personColumns: ["subject_token", "actor_token"],
  },
  // The decision-record ledger dies with the decided candidate —
  // the evaluation_request_items posture. The ledger records no decider:
  // where an actor is recorded at all it is candidacy_transitions.actor_token
  // (doc-stage and declined-verdict transitions); no reader ever projected
  // one from the ledger.
  candidacy_decision_records: {
    posture: "erased_cascade",
    account: "candidate",
    personColumns: ["person_id"],
    erasureFks: [{ column: "person_id" }],
  },
  // Under ADR-0098, the better-auth candidate-realm login identity
  // is mutable working state that dies with its person — the person FK
  // CASCADE erases the auth user, and sessions/accounts cascade from it.
  candidate_auth_users: {
    posture: "erased_cascade",
    account: "candidate",
    personColumns: ["email", "person_id"],
    erasureFks: [{ column: "person_id" }],
  },
  // `token` is the session secret the browser holds for this person.
  candidate_auth_sessions: {
    posture: "erased_cascade",
    account: "candidate",
    personColumns: ["token"],
    erasureFks: [{ column: "user_id", references: "candidate_auth_users" }],
  },
  // The `*_token` columns are for the OAuth token SECRETS of the person's
  // external login (not subject-token handles). Every write stores null in
  // them (ADR-0098), but the `_token$` detector matches the names, so they are
  // declared; the rows die with the auth user via the CASCADE chain.
  candidate_auth_accounts: {
    posture: "erased_cascade",
    account: "candidate",
    personColumns: ["access_token", "id_token", "refresh_token"],
    erasureFks: [{ column: "user_id", references: "candidate_auth_users" }],
  },
  // Candidate MCP OAuth clients: the row is third-party client
  // metadata, not person data — the registrant link is provenance only and
  // SET NULLs on user erasure (a client may hold OTHER persons' tokens,
  // which cascade from this row via client_id, so it must survive).
  candidate_auth_oauth_clients: {
    posture: "erased_set_null",
    account: "candidate",
    personColumns: [],
    erasureFks: [{ column: "user_id", references: "candidate_auth_users", onDelete: "set null" }],
  },
  // `token` is the SHA-256 of the OAuth 2.1 access-token SECRET a
  // third-party MCP client holds for this person; the rows die with the
  // auth user via the CASCADE chain (user_id is NOT NULL: an unbound OAuth
  // token cannot exist).
  candidate_auth_oauth_access_tokens: {
    posture: "erased_cascade",
    account: "candidate",
    personColumns: ["token"],
    erasureFks: [{ column: "user_id", references: "candidate_auth_users" }],
  },
  candidate_auth_oauth_consents: {
    posture: "erased_cascade",
    account: "candidate",
    personColumns: [],
    erasureFks: [{ column: "user_id", references: "candidate_auth_users" }],
  },
  // The 1.7 refresh tokens: the `token` column is the SHA-256 of
  // the refresh-token SECRET a third-party MCP client holds for this person;
  // the rows die with the auth user via the same CASCADE chain (user_id is
  // NOT NULL: an unbound refresh token cannot exist).
  candidate_auth_oauth_refresh_tokens: {
    posture: "erased_cascade",
    account: "candidate",
    personColumns: ["token"],
    erasureFks: [{ column: "user_id", references: "candidate_auth_users" }],
  },
  // The realm's protected-resource row (the canonical MCP URL, seeded by the
  // plugin), its client ↔ resource links and single-use client-assertion
  // ids: authorization-server configuration, no person data.
  candidate_auth_oauth_resources: { posture: "no_person_data", personColumns: [] },
  candidate_auth_oauth_client_resources: { posture: "no_person_data", personColumns: [] },
  candidate_auth_oauth_client_assertions: { posture: "no_person_data", personColumns: [] },
  // Candidate-chosen second factors — same erasure behavior as the
  // staff twins: TOTP registration and WebAuthn credentials die with the auth
  // user via the CASCADE chain.
  candidate_auth_two_factors: {
    posture: "erased_cascade",
    account: "candidate",
    personColumns: [],
    erasureFks: [{ column: "user_id", references: "candidate_auth_users" }],
  },
  candidate_auth_passkeys: {
    posture: "erased_cascade",
    account: "candidate",
    personColumns: [],
    erasureFks: [{ column: "user_id", references: "candidate_auth_users" }],
  },
  // better-auth's linkage-free token/state store: no FK, no token columns —
  // rows are short-lived (expires_at) one-time values (email verification,
  // magic links, oauth state) that better-auth consumes or expires; a value
  // may transiently embed an email inside its payload, but nothing durable
  // links a row to a person.
  candidate_auth_verifications: { posture: "no_person_data", personColumns: [] },
  // The staff realm has the same erasure behavior as the candidate set: the auth
  // user cascades from its person, everything else cascades from the user.
  staff_auth_users: {
    posture: "erased_cascade",
    account: "staff",
    personColumns: ["email", "person_id"],
    erasureFks: [{ column: "person_id" }],
  },
  // `token` is the session secret the browser holds for this person.
  staff_auth_sessions: {
    posture: "erased_cascade",
    account: "staff",
    personColumns: ["token"],
    erasureFks: [{ column: "user_id", references: "staff_auth_users" }],
  },
  staff_auth_accounts: {
    posture: "erased_cascade",
    account: "staff",
    personColumns: ["access_token", "id_token", "refresh_token"],
    erasureFks: [{ column: "user_id", references: "staff_auth_users" }],
  },
  staff_auth_verifications: { posture: "no_person_data", personColumns: [] },
  staff_auth_two_factors: {
    posture: "erased_cascade",
    account: "staff",
    personColumns: [],
    erasureFks: [{ column: "user_id", references: "staff_auth_users" }],
  },
  staff_auth_passkeys: {
    posture: "erased_cascade",
    account: "staff",
    personColumns: [],
    erasureFks: [{ column: "user_id", references: "staff_auth_users" }],
  },
  // Staff MCP OAuth clients: the candidate posture verbatim — the
  // row is third-party client metadata, not person data; the registrant link
  // is provenance only and SET NULLs on user erasure (a client may hold
  // OTHER members' tokens, which cascade from this row via client_id, so it
  // must survive).
  staff_auth_oauth_clients: {
    posture: "erased_set_null",
    account: "staff",
    personColumns: [],
    erasureFks: [{ column: "user_id", references: "staff_auth_users", onDelete: "set null" }],
  },
  // `token` is the SHA-256 of the OAuth 2.1 access-token SECRET a
  // third-party MCP client holds for this staff member; the rows die
  // with the auth user via the CASCADE chain (user_id is NOT NULL: an
  // unbound OAuth token cannot exist), and member removal and the EE side's
  // deprovisioning reach them through the same FK.
  staff_auth_oauth_access_tokens: {
    posture: "erased_cascade",
    account: "staff",
    personColumns: ["token"],
    erasureFks: [{ column: "user_id", references: "staff_auth_users" }],
  },
  staff_auth_oauth_consents: {
    posture: "erased_cascade",
    account: "staff",
    personColumns: [],
    erasureFks: [{ column: "user_id", references: "staff_auth_users" }],
  },
  // The 1.7 refresh tokens: the `token` column is the SHA-256 of
  // the refresh-token SECRET a third-party MCP client holds for this staff member;
  // the rows die with the auth user via the same CASCADE chain (user_id is
  // NOT NULL: an unbound refresh token cannot exist).
  staff_auth_oauth_refresh_tokens: {
    posture: "erased_cascade",
    account: "staff",
    personColumns: ["token"],
    erasureFks: [{ column: "user_id", references: "staff_auth_users" }],
  },
  // The realm's protected-resource row (the canonical MCP URL, seeded by the
  // plugin), its client ↔ resource links and single-use client-assertion
  // ids: authorization-server configuration, no person data.
  staff_auth_oauth_resources: { posture: "no_person_data", personColumns: [] },
  staff_auth_oauth_client_resources: { posture: "no_person_data", personColumns: [] },
  staff_auth_oauth_client_assertions: { posture: "no_person_data", personColumns: [] },
  // Organization IdP configuration belongs to the ORGANIZATION, not the staff
  // member who registered it: erasing the registrant only detaches the
  // audit reference (SET NULL); the row itself dies with the organization.
  staff_auth_sso_providers: {
    posture: "erased_set_null",
    account: "staff",
    personColumns: [],
    erasureFks: [{ column: "user_id", references: "staff_auth_users" }],
  },
  // The invitation dies with its INVITER (CASCADE). The invitee appears only
  // as a contact email (no FK can exist — they may not be a person yet):
  // when an invitee IS a person and gets erased, the `deletePerson` sweep
  // deletes rows addressed to their organization-scoped email (asserted in the
  // full-fixture erase test); tokens themselves expire in 7 days.
  org_staff_invitations: {
    posture: "erased_cascade",
    account: "staff",
    personColumns: ["email", "invited_by_person_id"],
    erasureFks: [{ column: "invited_by_person_id" }],
  },
  // Pre-account signup ledger (ADR-0120): FK-less by design — the
  // applicant may not be a person yet, and nothing is issued before the
  // token is consumed. When the applicant IS a person and gets erased, the
  // `deletePerson` sweep deletes rows addressed to their email (via the
  // owning module's `deleteOrgSignupRequestsByEmail`, asserted in the
  // full-fixture erase test); independent of erasure, the daily
  // `org:signup_purge` cron self-destructs every row on a 24h/7d clock.
  org_signup_requests: { posture: "erased_in_sweep", account: "staff", personColumns: ["email"] },
  // In-flight phone verification: the person FK CASCADE erases the
  // row structurally. `phone` is declared for honesty — the detector pattern
  // does not see it, but the destination number is person PII.
  phone_verification_requests: {
    posture: "erased_cascade",
    account: "candidate",
    personColumns: ["person_id", "phone"],
    erasureFks: [{ column: "person_id" }],
  },
  // Evaluation is mutable working state, not capture: label free text must die with the person, so the
  // person FK CASCADE erases the row structurally (the talent_pool_members posture).
  candidate_evaluations: {
    posture: "erased_cascade",
    account: "candidate",
    personColumns: ["person_id"],
    erasureFks: [{ column: "person_id" }],
  },
  // Polymorphic owner (`owner_type` = 'person' | 'job'), so no FK exists —
  // the `deletePerson` sweep deletes the person-owned rows explicitly.
  chunks: { posture: "erased_in_sweep", account: "candidate", personColumns: ["owner_id"] },
  consent_records: { posture: "pseudonymous_survivor", personColumns: ["person_token"] },
  // Legal-document acceptance capture: FK-less token, survives the
  // person's erasure unlinkably — the after-the-fact evidence the Employment Security Act Q&A (question 3-6)
  // asks for, with no path back to an identity (the consent_records balance).
  legal_acceptances: { posture: "pseudonymous_survivor", personColumns: ["person_token"] },
  disclosure_events: {
    posture: "pseudonymous_survivor",
    personColumns: ["person_token"],
  },
  // The tenure record is mutable current state, not capture: the
  // person FK CASCADE erases it structurally; the fact-of-record survives in
  // candidacy_transitions + match_outcomes. `candidacy_id` also cascades
  // (itself erased_cascade), so either edge alone would carry the erasure.
  employments: {
    posture: "erased_cascade",
    account: "candidate",
    personColumns: ["person_id"],
    erasureFks: [{ column: "person_id" }, { column: "candidacy_id", references: "candidacies" }],
  },
  // An evaluation-request item dies with its candidate; the request
  // itself survives with the remaining items — no ghost entries.
  evaluation_request_items: {
    posture: "erased_cascade",
    account: "candidate",
    personColumns: ["person_id"],
    erasureFks: [{ column: "person_id" }],
  },
  // The request is mutable working state, NOT
  // capture: it dies with either its requester or its evaluator — both
  // person axes are real CASCADE FKs, so either erasure alone removes the row.
  evaluation_requests: {
    posture: "erased_cascade",
    account: "staff",
    personColumns: ["requester_person_id", "evaluator_person_id"],
    erasureFks: [{ column: "requester_person_id" }, { column: "evaluator_person_id" }],
  },
  // `item_ref` holds the shown person's `subject_token` when `item_kind` is
  // 'person' — an opaque token by construction, declared for honesty.
  impressions: { posture: "pseudonymous_survivor", personColumns: ["viewer_token", "item_ref"] },
  interests: { posture: "pseudonymous_survivor", personColumns: ["actor_token", "person_token"] },
  // The confirmation ledger survives the pair's erasable rows without naming
  // a person at all: `candidacy_ref` is a deliberately FK-less opaque ref to
  // the candidacy (an operational row that CASCADEs with the person), not a
  // person column — the `candidacy_transitions.candidacy_id` treatment. What
  // keeps the ledger out of the sweep's reach is the absence of any FK to
  // `persons` plus the `forbid_mutation` trigger, so a person's erasure never
  // shrinks a month's count.
  interview_confirmations: { posture: "no_person_data", personColumns: [] },
  // The row erases transitively with its CANDIDATE, `candidacy_id` → `candidacies.person_id` → `persons`, both
  // edges ON DELETE CASCADE. The confirmer axis (`confirmed_by_person_id`, a staff person) and the repropose
  // actor axis (`cancelled_by_person_id`) merely clear on that person's erasure — SET NULL, the
  // `thread_workstates.assignee_person_id` posture — and a NULL actor never renders on the decision log surface
  // (no invented names).
  interview_slots: {
    posture: "erased_cascade",
    account: "candidate",
    personColumns: ["confirmed_by_person_id", "cancelled_by_person_id"],
    erasureFks: [
      { column: "candidacy_id", references: "candidacies" },
      { column: "confirmed_by_person_id", onDelete: "set null" },
      { column: "cancelled_by_person_id", onDelete: "set null" },
    ],
  },
  // The agent brief is per-job business data: five free-text columns about the seat, not a person. It
  // dies with its job (FK CASCADE).
  job_briefs: { posture: "no_person_data", personColumns: [] },
  // The organization's registered job conditions are per-job business data about the seat —
  // the staff's own sentences and their compiled rules, not a person. They die with their job (FK CASCADE).
  job_conditions: { posture: "no_person_data", personColumns: [] },
  // A brief version row records when a version was saved and holds none of its text — no person
  // axis; dies with its job (FK CASCADE), the `job_versions` posture.
  job_brief_versions: { posture: "no_person_data", personColumns: [] },
  // Criteria derived from a brief version are seat-side evaluation text — no person axis;
  // die with their job (FK CASCADE).
  job_evaluation_forms: { posture: "no_person_data", personColumns: [] },
  job_brief_criteria: { posture: "no_person_data", personColumns: [] },
  // The daily LLM budget ledger (ADR-0199) counts service-wide attempts per (budget day, lane) —
  // an internal operating-cost counter with no person axis anywhere.
  llm_spend_ledger: { posture: "no_person_data", personColumns: [] },
  // The per-person daily SMS attempt counter (ADR-0213) holds only (day, person_id, count) —
  // no numbers, no bodies — and dies with its person like any person-owned operating counter.
  sms_spend_ledger: {
    posture: "erased_cascade",
    account: "candidate",
    personColumns: ["person_id"],
    erasureFks: [{ column: "person_id" }],
  },
  // The per-send receipt of a verification / two-factor code SMS holds
  // (person_id, purpose, provider sid, the carrier's verdict) — no numbers, no bodies,
  // no codes — and dies with its person like the spend counter beside it. The sid is read
  // into the job that deletes the provider's record before the row goes.
  sms_code_sends: {
    posture: "erased_cascade",
    account: "candidate",
    personColumns: ["person_id"],
    erasureFks: [{ column: "person_id" }],
  },
  // A fit report's judgments seat candidate-derived FREE TEXT evidence, so like
  // `candidate_job_assessments` the row takes a real `person_id` FK and dies with its person.
  job_fit_reports: {
    posture: "erased_cascade",
    account: "candidate",
    personColumns: ["person_id"],
    erasureFks: [{ column: "person_id" }],
  },
  // Brief-revision proposals are job-owned working state whose payload carries evidence
  // REFS ONLY (no note text second home — the sources cascade, the display degrades to a count).
  // The row holds a decision and its time, and no person; it dies with its job.
  job_brief_revision_proposals: { posture: "no_person_data", personColumns: [] },
  // A "Next action" response is per-(job, rule, refKey) organization working state (rule id + closed response word, no
  // person axis); dies with its job.
  employer_ask_responses: { posture: "no_person_data", personColumns: [] },
  // Per-job staff assignments are a mutable routing hint with the same
  // posture as org_memberships: the person FK CASCADE sweeps a person's
  // assignments on erasure; the job and everyone else's rows survive.
  job_staff_assignments: {
    posture: "erased_cascade",
    account: "staff",
    personColumns: ["person_id"],
    erasureFks: [{ column: "person_id" }],
  },
  job_versions: { posture: "no_person_data", personColumns: [] },
  job_external_publications: { posture: "no_person_data", personColumns: [] },
  // The publication outbox holds ids, versions and instants of a job's public
  // URL — no person axis, no body; no FK to `jobs` on purpose so a deleted
  // job's tombstone survives it, the organization FK cascading (ADR-0234).
  job_publication_outbox: { posture: "no_person_data", personColumns: [] },
  // The delivery receipts hold a destination, a job ref, a version,
  // vocabulary words, a count and instants — no person axis, no URL, no body;
  // the organization FK cascades (ADR-0251).
  job_publication_deliveries: { posture: "no_person_data", personColumns: [] },
  // Internal credential/client references are indirect person references,
  // not authentication material; they survive without a live identity FK.
  job_external_publication_changes: {
    posture: "pseudonymous_survivor",
    personColumns: ["subject_token", "credential_id", "client_id"],
  },
  jobs: { posture: "no_person_data", personColumns: [] },
  match_outcomes: { posture: "pseudonymous_survivor", personColumns: ["person_token"] },
  // The material consent ledger (ADR-0159): tokens only, `material_id`
  // deliberately FK-less — the consent_records posture, so a person's
  // erasure (which CASCADEs the materials themselves) never shrinks it.
  material_consent_records: {
    posture: "pseudonymous_survivor",
    personColumns: ["person_token"],
  },
  // The person-level disclosure-policy stream: tokens only, the
  // consent_records posture — the setting's history survives erasure
  // unlinkably.
  disclosure_policy_records: {
    posture: "pseudonymous_survivor",
    personColumns: ["person_token"],
  },
  // The contact-share ledger: tokens only, value-free (the rows
  // carry which channel was shared with which company, never the address or
  // number itself) — the consent_records posture; erasure never shrinks it.
  contact_share_records: {
    posture: "pseudonymous_survivor",
    personColumns: ["person_token"],
  },
  messages: {
    posture: "erased_cascade",
    account: "thread_role",
    personColumns: ["sender_person_id"],
    erasureFks: [{ column: "sender_person_id" }],
  },
  // matchwire's draft of the person's next reply: erasable content
  // derived from both sides' words. It dies with its owner (`person_id`
  // CASCADE) and — through `message_id` CASCADE onto `messages`, which
  // CASCADEs with its sender — with the company-side author of the message it
  // answers; `message_id` is a message ref, not a person column.
  conversation_reply_drafts: {
    posture: "erased_cascade",
    account: "candidate",
    personColumns: ["person_id"],
    erasureFks: [{ column: "person_id" }],
  },
  // matchwire's draft of the person's note for a job they found themselves: erasable content
  // derived from the person's own profile and a
  // published posting. It dies with its owner (`person_id` CASCADE); `job_id`
  // is a job ref, not a person column.
  interest_note_drafts: {
    posture: "erased_cascade",
    account: "candidate",
    personColumns: ["person_id"],
    erasureFks: [{ column: "person_id" }],
  },
  // A fact the company asked the person for in a chat: ids and a section
  // only, derived from the company's words. It dies with its owner
  // (`person_id` CASCADE) and — through `message_id` CASCADE onto `messages`,
  // which CASCADEs with its sender — with the company-side author of the
  // asking message; `message_id` is a message ref, not a person column.
  conversation_asked_facts: {
    posture: "erased_cascade",
    account: "candidate",
    personColumns: ["person_id"],
    erasureFks: [{ column: "person_id" }],
  },
  // `subject_ref` holds the notified-about person's `subject_token` when
  // `subject_kind` is 'person' (mirrors `impressions.item_ref`) — declared
  // for honesty, the detector cannot find `_ref` columns.
  notification_deliveries: {
    posture: "pseudonymous_survivor",
    personColumns: ["recipient_token", "subject_ref"],
  },
  // The dedupe lock ledger has the same survivor posture as the delivery
  // log it guards (the recipient appears only as an opaque token; deleting
  // lock rows would re-deliver duplicates after erasure).
  notification_dedupe: {
    posture: "pseudonymous_survivor",
    personColumns: ["recipient_token"],
  },
  // A kind×channel notification preference is a person-owned, erasable
  // override row (the subscriptions posture); dies with its person.
  notification_preferences: {
    posture: "erased_cascade",
    account: "person",
    personColumns: ["person_id"],
    erasureFks: [{ column: "person_id" }],
  },
  // The person's own drafting instruction per moment is a
  // person-owned, erasable override row — the notification_preferences
  // posture; dies with its person.
  drafting_instructions: {
    posture: "erased_cascade",
    account: "person",
    personColumns: ["person_id"],
    erasureFks: [{ column: "person_id" }],
  },
  // The one table of occupations is global collector data: a
  // number, four display names, one embedding and the tidied mark per row,
  // no person column and no FK to a person. A word someone typed is a
  // cross-organization census term in the `skill_terms` posture (ADR-0155);
  // a row nobody references is swept daily, not erased.
  occupations: { posture: "no_person_data", personColumns: [] },
  // The near-duplicate merge's ledger: two occupation numbers, a
  // similarity, an embedder id, the folded row's four tidied display names
  // and two counts — an occupation's names, never a person's; no person
  // column, no FK to a person. Privacy by structure, like `occupations`.
  occupation_merges: { posture: "no_person_data", personColumns: [] },
  org_memberships: {
    posture: "erased_cascade",
    account: "staff",
    personColumns: ["person_id"],
    erasureFks: [{ column: "person_id" }],
  },
  // The employer import tray is organization-owned working state (source refs
  // + grown fragments about the COMPANY/JOB, never about a person); no
  // person-referencing columns by design (the organization_profiles
  // posture — generalizing profile_import_sources was rejected exactly
  // because the two rows' erasure semantics differ).
  organization_import_sources: { posture: "no_person_data", personColumns: [] },
  // An outbound source connection (ADR-0148) is the ORGANIZATION's asset and
  // does not record who connected it. `account_label` holds the address of a
  // Google Drive account, so the erasure sweep deletes the row, tokens
  // included, when that address is proved to be the erased person's. Every
  // other row stays, and so does every row when a person only leaves.
  // access_token / refresh_token hold the provider's OAuth material for the
  // org connection.
  organization_source_connections: {
    posture: "erased_in_sweep",
    account: "staff",
    personColumns: ["access_token", "account_label", "refresh_token"],
  },
  // Org-wide brief defaults are organization-level judgment
  // principles about seats, never about a person — no person-referencing
  // columns (the organization_profiles posture); die with the organization.
  organization_brief_defaults: { posture: "no_person_data", personColumns: [] },
  // Org-defaults snapshots carry the same row document per version — no
  // person axis; die with the organization (the job_brief_versions posture).
  organization_brief_default_versions: { posture: "no_person_data", personColumns: [] },
  // The company profile is organization-level business data (intro/facts/
  // links), no person-referencing columns (the organizations posture).
  organization_profiles: { posture: "no_person_data", personColumns: [] },
  // The organization's declared known names are organization-level
  // business data, no person-referencing columns; die with the organization.
  organization_known_names: { posture: "no_person_data", personColumns: [] },
  organizations: { posture: "no_person_data", personColumns: [] },
  // The candidate's calendar connections are personal assets (ADR-0169 — the
  // deliberate inverse of organization_source_connections): the rows die with
  // their person. external_account_id is declared for honesty — the pattern
  // cannot see it, but a provider account id identifies the person outside.
  person_calendar_connections: {
    posture: "erased_cascade",
    account: "person",
    personColumns: [
      "person_id",
      "external_account_id",
      "account_email",
      "access_token",
      "refresh_token",
    ],
    erasureFks: [{ column: "person_id" }],
  },
  // `subject_token` is the token MINT: deleting the row destroys the
  // token↔person mapping that makes every survivor unlinkable.
  // The display name and the verified phone number are declared for honesty:
  // the detector pattern does not see them, and the identity root erases
  // whole rows anyway.
  persons: {
    posture: "identity_root",
    personColumns: ["email", "subject_token", "name", "phone"],
  },
  // Import-tray working state is the person's private draft
  // material (source refs + grown fragments); dies with its person.
  profile_import_sources: {
    posture: "erased_cascade",
    account: "candidate",
    personColumns: ["person_id"],
    erasureFks: [{ column: "person_id" }],
  },
  profile_versions: {
    posture: "erased_cascade",
    account: "candidate",
    personColumns: ["person_id"],
    erasureFks: [{ column: "person_id" }],
  },
  erased_selection_counts: { posture: "no_person_data", personColumns: [] },
  requisitions: { posture: "no_person_data", personColumns: [] },
  // The harvested skill-term aggregate (ADR-0155) stores only the term and its
  // census; no person, organization, token, or email column exists (privacy by
  // structure, not by policy). Erasure recounts the names the person stated in
  // its own transaction (recountPersonTerms).
  skill_terms: { posture: "no_person_data", personColumns: [] },
  // The company-name aggregate mirrors skill_terms (ADR-0155): term + census
  // only, privacy by structure.
  company_terms: { posture: "no_person_data", personColumns: [] },
  // The certificate-name aggregate mirrors skill_terms (ADR-0155): term +
  // census only, privacy by structure.
  cert_terms: { posture: "no_person_data", personColumns: [] },
  // The public-job skill vocabulary (ADR-0242) mirrors skill_terms on the job
  // side: term + census only, no person, organization, token or email column
  // — privacy by structure. Nothing here belongs to a person.
  job_skill_terms: { posture: "no_person_data", personColumns: [] },
  // A material request dies with its asked CANDIDATE (`person_id` CASCADE —
  // the row carries the ask's free-text note, so it must not survive the
  // person), while the filing STAFF member's erasure merely clears the hand
  // (`requested_by_person_id` SET NULL, the interview_slots confirmed_by
  // posture): the ask and its outcome survive as organization working state.
  // `resolved_material_id` is a deliberately FK-less opaque ref (ADR-0159's
  // material_id posture) — never an erasure axis.
  material_requests: {
    posture: "erased_cascade",
    account: "candidate",
    personColumns: ["person_id", "requested_by_person_id"],
    erasureFks: [
      { column: "person_id" },
      { column: "requested_by_person_id", onDelete: "set null" },
    ],
  },
  // Agent activity event capture is append-only and PII-free, with an opaque person_token, no persons FK —
  // survives erasure unlinkably (the `interests` posture: aggregates stay stable across erasure by design).
  agent_activity_events: {
    posture: "pseudonymous_survivor",
    personColumns: ["person_token"],
  },
  // The assessment describes the person, so deleting the person also deletes the assessment.
  candidate_job_assessments: {
    posture: "erased_cascade",
    account: "candidate",
    personColumns: ["person_id"],
    erasureFks: [{ column: "person_id" }],
  },
  "restricted.protected_attributes": {
    posture: "erased_cascade",
    account: "candidate",
    personColumns: ["person_id"],
    erasureFks: [{ column: "person_id" }],
  },
  // "Requests for you" responses are a person-owned, erasable preference (the subscriptions posture); die with
  // its person.
  suggestion_dismissals: {
    posture: "erased_cascade",
    account: "candidate",
    personColumns: ["person_id"],
    erasureFks: [{ column: "person_id" }],
  },
  // Frame-consultation responses are the same person-owned, erasable preference (the
  // suggestion_dismissals posture): the candidate's own negative answer to a frame
  // card, written from the candidate session — swept by the
  // candidate close like its two sibling dismissal ledgers.
  frame_consultation_dismissals: {
    posture: "erased_cascade",
    account: "candidate",
    personColumns: ["person_id"],
    erasureFks: [{ column: "person_id" }],
  },
  // Membership is mutable working state, not capture: the person
  // FK CASCADE removes an erased person from every pool structurally — no
  // unlinkable ghost entries (the token-based alternative was rejected).
  talent_pool_members: {
    posture: "erased_cascade",
    account: "candidate",
    personColumns: ["person_id"],
    erasureFks: [{ column: "person_id" }],
  },
  // Organization settings content (kind + name + job anchor): no person FK
  // and no tokens, so the pool itself survives member erasure.
  talent_pools: { posture: "no_person_data", personColumns: [] },
  thread_participants: {
    posture: "erased_cascade",
    account: "thread_role",
    personColumns: ["person_id"],
    erasureFks: [{ column: "person_id" }],
  },
  thread_workstates: {
    posture: "erased_set_null",
    account: "staff",
    personColumns: ["assignee_person_id"],
    erasureFks: [{ column: "assignee_person_id" }],
  },
  // `subject_ref` typewise admits `subject_kind='person'`, but the only
  // writer (the messaging seam) creates job-topic threads exclusively —
  // revisit this classification when a person-subject writer appears.
  threads: { posture: "no_person_data", personColumns: [] },
  // A chat's topic history: job references only, dying with the thread.
  thread_topics: { posture: "no_person_data", personColumns: [] },
  // The agreement record (ADR-0229) is the seat of the selection history
  // recorded on the agreed terms, which survives the candidate: the
  // candidate reference clears (person_id SET NULL, by erasure or by the
  // candidate account's close) and the row stays, naming nobody, so the
  // history keeps the seat it had. The recording staff member is
  // SET NULL too — the row then reads “the other party”, never a name — but that hand
  // is the staff side's, cleared only when that person goes.
  agreements: {
    posture: "erased_set_null",
    account: "candidate",
    personColumns: ["person_id", "recorded_by_person_id"],
    erasureFks: [{ column: "person_id" }, { column: "recorded_by_person_id", account: "staff" }],
  },
  // The proposal request (ADR-0231) is the candidate's own move and dies
  // with them (person_id CASCADE); the chat it names CASCADEs with the thread.
  proposal_requests: {
    posture: "erased_cascade",
    account: "candidate",
    personColumns: ["person_id"],
    erasureFks: [{ column: "person_id" }],
  },
  // The issuer trust registry references organizations only:
  // issuer_ref identifies an external credential issuer, never a person.
  trusted_issuers: { posture: "no_person_data", personColumns: [] },
  // The person-axis endpoint is the person's OWN egress configuration (the
  // push_subscriptions posture): the owner IS the FK, so it dies with them.
  // The job axis's endpoint table is the EE module's, where its
  // `pseudonymous_survivor` posture is `EE_TABLE_DISCIPLINE`'s
  // `pseudonymousColumns` seat.
  person_webhook_endpoints: {
    posture: "erased_cascade",
    account: "person",
    personColumns: ["person_id"],
    erasureFks: [{ column: "person_id" }],
  },
  // The person-axis attempt log stores endpoint/delivery refs and transport
  // metadata only — the person-touching fact lives in the referenced
  // notification_deliveries capture row; erases transitively with its
  // endpoint (CASCADE) — classified no_person_data because no column
  // references a person. The job axis's attempt log is the EE module's.
  person_webhook_deliveries: { posture: "no_person_data", personColumns: [] },
  // The email attempt log stores only a delivery ref and transport metadata;
  // deliberately NO address column (render-at-send); the person-touching
  // fact lives in the referenced notification_deliveries capture row. The
  // receipt (message_id, smtp_response) opens the mail service's own record,
  // which shows the address, so the sweep sets both to NULL.
  email_deliveries: { posture: "no_person_data", personColumns: [] },
  // The SMS attempt log mirrors it: a delivery ref and transport metadata
  // only, deliberately NO number column (render-at-send; this layer never
  // holds a number, ADR-0213) — the person-touching fact lives in the
  // referenced notification_deliveries capture row. provider_message_id opens
  // the provider's own record, which shows the number: the sweep reads it into
  // the job that deletes that record, then sets it to NULL.
  sms_deliveries: { posture: "no_person_data", personColumns: [] },
  // Provider bounce/complaint ledger (ADR-0124): sender-reputation
  // protection must OUTLIVE the person, so the row survives erasure — and
  // may honestly do so because it stores only the SHA-256 of the normalized
  // address. `email_hash` escapes the `email` detector pattern by suffix;
  // declared for honesty as the pseudonymous person reference it is.
  email_suppressions: { posture: "pseudonymous_survivor", personColumns: ["email_hash"] },
  // A Web Push device registration is a person-owned, erasable device
  // fact (the subscriptions posture); dies with its person. `auth` is the
  // browser-minted encryption key the `_token`-adjacent detector does not
  // match — declared for honesty alongside the FK column.
  push_subscriptions: {
    posture: "erased_cascade",
    account: "person",
    personColumns: ["person_id", "auth"],
    erasureFks: [{ column: "person_id" }],
  },
  // The push attempt log stores subscription and delivery refs plus transport
  // metadata only; erases transitively with its subscription (CASCADE) —
  // classified no_person_data because no column references a person.
  push_deliveries: { posture: "no_person_data", personColumns: [] },
  verification_annotations: {
    posture: "pseudonymous_survivor",
    personColumns: ["person_token", "verified_by_token"],
  },
};

/** SQL column names per qualified table, straight from the Drizzle schema (DB-free). */
export function listSchemaTableColumns(): Record<string, string[]> {
  const columns: Record<string, string[]> = {};
  for (const value of Object.values(schema)) {
    if (is(value, PgTable)) {
      const config = getTableConfig(value);
      columns[qualifiedTableName(config.name, config.schema)] = config.columns
        .map((column) => column.name)
        .sort();
    }
  }
  return columns;
}

export interface ErasureCoverageGap {
  table: string;
  kind:
    | "unclassified_table"
    | "stale_classification"
    | "undeclared_person_column"
    | "unknown_declared_column"
    | "missing_erasure_fk_declaration"
    | "unexpected_erasure_fk_declaration"
    | "erasure_fk_not_in_migrations"
    | "cascade_target_not_erased"
    | "unexpected_persons_fk"
    | "undeclared_persons_fk"
    | "missing_person_columns"
    | "unexpected_person_columns"
    | "missing_account"
    | "unexpected_account"
    | "account_mismatch";
  detail: string;
}

export interface ErasureCoverageInput {
  /** Qualified table names (production: `listSchemaTables()`). */
  tables: string[];
  /** SQL column names per table (production: `listSchemaTableColumns()`). */
  columnsByTable: Record<string, string[]>;
  /** The classification under test (production: {@link PERSON_ERASURE_CLASSIFICATION}). */
  classification: Record<string, ErasureClassification>;
  /** Concatenation of every `drizzle/*.sql` migration. */
  migrationsSql: string;
}

interface LiveForeignKey {
  constraint: string;
  column: string;
  /** Qualified only outside `public` — the `listSchemaTables()` spelling. */
  target: string;
  onDelete: string;
}

const QUALIFIED_IDENTIFIER = '(?:"([a-z0-9_]+)"\\.)?"([a-z0-9_]+)"';

function qualify(schema: string | undefined, name: string): string {
  return schema === undefined || schema === "public" ? name : `${schema}.${name}`;
}

/**
 * The foreign keys the migration chain leaves STANDING, per table. Replayed in
 * chain order (the chain is forward-only): an `ADD CONSTRAINT … FOREIGN KEY`
 * adds the edge; a later `DROP CONSTRAINT` of that name, a `DROP COLUMN` of
 * the edge's column, or a `DROP TABLE` retires it — a dropped edge stops
 * counting the way a dropped table does, so the gate reads the schema the
 * chain produces, not every edge it ever declared.
 */
function liveForeignKeys(migrationsSql: string): Map<string, LiveForeignKey[]> {
  const live = new Map<string, LiveForeignKey[]>();
  const pattern = new RegExp(
    `ALTER TABLE ${QUALIFIED_IDENTIFIER} ADD CONSTRAINT "([^"]+)" FOREIGN KEY \\("([^"]+)"\\) ` +
      `REFERENCES ${QUALIFIED_IDENTIFIER}\\("id"\\) ON DELETE (cascade|set null|set default|restrict|no action)` +
      `|ALTER TABLE ${QUALIFIED_IDENTIFIER} DROP CONSTRAINT "([^"]+)"` +
      `|ALTER TABLE ${QUALIFIED_IDENTIFIER} DROP COLUMN "([^"]+)"` +
      `|DROP TABLE ${QUALIFIED_IDENTIFIER}`,
    "g",
  );
  for (const match of migrationsSql.matchAll(pattern)) {
    const [
      ,
      addSchema,
      addTable,
      constraint,
      column,
      targetSchema,
      targetTable,
      onDelete,
      dropConstraintSchema,
      dropConstraintTable,
      droppedConstraint,
      dropColumnSchema,
      dropColumnTable,
      droppedColumn,
      dropTableSchema,
      droppedTable,
    ] = match;
    if (addTable !== undefined) {
      const key = qualify(addSchema, addTable);
      const edges = live.get(key) ?? [];
      edges.push({
        constraint: constraint as string,
        column: column as string,
        target: qualify(targetSchema, targetTable as string),
        onDelete: onDelete as string,
      });
      live.set(key, edges);
    } else if (dropConstraintTable !== undefined) {
      const key = qualify(dropConstraintSchema, dropConstraintTable);
      live.set(
        key,
        (live.get(key) ?? []).filter((fk) => fk.constraint !== droppedConstraint),
      );
    } else if (dropColumnTable !== undefined) {
      const key = qualify(dropColumnSchema, dropColumnTable);
      live.set(
        key,
        (live.get(key) ?? []).filter((fk) => fk.column !== droppedColumn),
      );
    } else if (droppedTable !== undefined) {
      live.delete(qualify(dropTableSchema, droppedTable));
    }
  }
  return live;
}

function isMissingErasureFkDeclaration(erasedByFk: boolean, entry: ErasureClassification) {
  return erasedByFk && (entry.erasureFks === undefined || entry.erasureFks.length === 0);
}

function pushUndeclaredPersonsFkGaps(
  entry: ErasureClassification,
  liveFks: Map<string, LiveForeignKey[]>,
  table: string,
  gaps: ErasureCoverageGap[],
) {
  const declaredFkColumns = new Set((entry.erasureFks ?? []).map((fk) => fk.column));
  const personsFkColumns = (liveFks.get(table) ?? [])
    .filter((fk) => fk.target === "persons")
    .map((fk) => fk.column);
  for (const column of personsFkColumns) {
    if (!declaredFkColumns.has(column)) {
      gaps.push({
        table,
        kind: "undeclared_persons_fk",
        detail: `FK column "${column}" references persons but is not declared in erasureFks`,
      });
    }
  }
}

function pushFkPostureGaps(
  entry: ErasureClassification,
  liveFks: Map<string, LiveForeignKey[]>,
  table: string,
  gaps: ErasureCoverageGap[],
  classification: Record<string, ErasureClassification>,
) {
  const postureOnDelete = entry.posture === "erased_cascade" ? "cascade" : "set null";
  for (const fk of entry.erasureFks ?? []) {
    const target = fk.references ?? "persons";
    const onDelete = fk.onDelete ?? postureOnDelete;
    const standing = (liveFks.get(table) ?? []).some(
      (live) => live.column === fk.column && live.target === target && live.onDelete === onDelete,
    );
    if (!standing) {
      gaps.push({
        table,
        kind: "erasure_fk_not_in_migrations",
        detail: `no FK "${fk.column}" → ${target}(id) ON DELETE ${onDelete} in drizzle/*.sql`,
      });
    }
    // A transitive CASCADE must land on a table that itself cascades away.
    const isTransitive = target !== "persons";
    if (isTransitive && classification[target]?.posture !== "erased_cascade") {
      gaps.push({
        table,
        kind: "cascade_target_not_erased",
        detail: `transitive erasure target "${target}" is not classified erased_cascade`,
      });
    }
    // ... on the SAME side: a child cannot outlive or pre-decease its
    // parent's account, so the chain declares one account throughout.
    const targetAccount = classification[target]?.account;
    if (
      isTransitive &&
      targetAccount !== undefined &&
      entry.account !== undefined &&
      targetAccount !== entry.account
    ) {
      gaps.push({
        table,
        kind: "account_mismatch",
        detail: `declares account "${entry.account}" but cascades from "${target}" (account "${targetAccount}")`,
      });
    }
  }
  // Every persons FK on an FK-postured table must be a DECLARED erasure
  // edge — a second persons FK added later (e.g. ON DELETE RESTRICT)
  // must fail here, not at erasure time.
  pushUndeclaredPersonsFkGaps(entry, liveFks, table, gaps);
}

function pushStaleClassificationGaps(
  classification: Record<string, ErasureClassification>,
  tableSet: Set<string>,
  gaps: ErasureCoverageGap[],
) {
  for (const table of Object.keys(classification).sort()) {
    if (!tableSet.has(table)) {
      gaps.push({
        table,
        kind: "stale_classification",
        detail: "classified in PERSON_ERASURE_CLASSIFICATION but absent from src/schema.ts",
      });
    }
  }
}

function pushUndeclaredPersonColumnGaps(
  columns: string[],
  declared: Set<string>,
  gaps: ErasureCoverageGap[],
  table: string,
) {
  for (const column of columns) {
    if (PERSON_REFERENCE_COLUMN_PATTERN.test(column) && !declared.has(column)) {
      gaps.push({
        table,
        kind: "undeclared_person_column",
        detail: `column "${column}" matches the person-reference pattern but is not declared in personColumns`,
      });
    }
  }
}

function pushUnknownDeclaredColumnGaps(
  columns: string[],
  entry: ErasureClassification,
  gaps: ErasureCoverageGap[],
  table: string,
) {
  const columnSet = new Set(columns);
  for (const column of [
    ...entry.personColumns,
    ...(entry.erasureFks ?? []).map((fk) => fk.column),
  ]) {
    if (!columnSet.has(column)) {
      gaps.push({
        table,
        kind: "unknown_declared_column",
        detail: `declared column "${column}" does not exist on the table`,
      });
    }
  }
}

function pushAccountPostureGaps(
  erased: boolean,
  entry: ErasureClassification,
  gaps: ErasureCoverageGap[],
  table: string,
) {
  if (erased && entry.account === undefined) {
    gaps.push({
      table,
      kind: "missing_account",
      detail: `posture "${entry.posture}" requires an account (candidate / staff / person / thread_role)`,
    });
  }
  if (!erased && entry.account !== undefined) {
    gaps.push({
      table,
      kind: "unexpected_account",
      detail: `posture "${entry.posture}" must not declare an account — only erased rows belong to one`,
    });
  }
}

function pushPersonColumnsPostureGaps(
  entry: ErasureClassification,
  gaps: ErasureCoverageGap[],
  table: string,
) {
  if (entry.posture === "pseudonymous_survivor" && entry.personColumns.length === 0) {
    gaps.push({
      table,
      kind: "missing_person_columns",
      detail:
        "pseudonymous_survivor must declare its token column(s) — otherwise it is no_person_data",
    });
  }
  if (entry.posture === "no_person_data" && entry.personColumns.length > 0) {
    gaps.push({
      table,
      kind: "unexpected_person_columns",
      detail: "no_person_data must declare zero person columns — reclassify the table",
    });
  }
}

function pushErasureFkDeclarationGaps(
  erasedByFk: boolean,
  entry: ErasureClassification,
  gaps: ErasureCoverageGap[],
  table: string,
) {
  if (isMissingErasureFkDeclaration(erasedByFk, entry)) {
    gaps.push({
      table,
      kind: "missing_erasure_fk_declaration",
      detail: `posture "${entry.posture}" requires at least one declared erasure FK`,
    });
  }
  if (!erasedByFk && entry.erasureFks !== undefined) {
    gaps.push({
      table,
      kind: "unexpected_erasure_fk_declaration",
      detail: `posture "${entry.posture}" must not declare erasure FKs`,
    });
  }
}

/**
 * Diff the classification against the schema's tables/columns and the
 * migrations SQL. Empty result = full, verified coverage.
 */
export function findErasureCoverageGaps(input: ErasureCoverageInput): ErasureCoverageGap[] {
  const { tables, columnsByTable, classification, migrationsSql } = input;
  const liveFks = liveForeignKeys(migrationsSql);
  const gaps: ErasureCoverageGap[] = [];
  const tableSet = new Set(tables);

  pushStaleClassificationGaps(classification, tableSet, gaps);

  for (const table of tables) {
    const entry = classification[table];
    if (entry === undefined) {
      gaps.push({
        table,
        kind: "unclassified_table",
        detail:
          "missing from PERSON_ERASURE_CLASSIFICATION — classify its erasure posture " +
          "(packages/db/src/erasure-coverage.ts, ADR-0092) before merging",
      });
      continue;
    }

    const columns = columnsByTable[table] ?? [];
    const declared = new Set(entry.personColumns);

    // Undeclared person-referencing column = an escape hatch; close it.
    pushUndeclaredPersonColumnGaps(columns, declared, gaps, table);
    // Declared columns must exist (a rename must update the registry).
    pushUnknownDeclaredColumnGaps(columns, entry, gaps, table);

    const erasedByFk = entry.posture === "erased_cascade" || entry.posture === "erased_set_null";
    const erased = erasedByFk || entry.posture === "erased_in_sweep";
    // Every erased row belongs to one account (the candidate close derives
    // its sweep from this); nothing else may claim one.
    pushAccountPostureGaps(erased, entry, gaps, table);
    pushErasureFkDeclarationGaps(erasedByFk, entry, gaps, table);

    if (erasedByFk) {
      pushFkPostureGaps(entry, liveFks, table, gaps, classification);
    } else if (
      entry.posture !== "identity_root" &&
      // Survivors, sweep-erased, and no-person tables must not FK persons —
      // an FK would either block the sweep or silently change the posture.
      (liveFks.get(table) ?? []).some((fk) => fk.target === "persons")
    ) {
      gaps.push({
        table,
        kind: "unexpected_persons_fk",
        detail: `posture "${entry.posture}" forbids an FK to persons, but drizzle/*.sql declares one`,
      });
    }

    pushPersonColumnsPostureGaps(entry, gaps, table);
  }

  return gaps;
}

/** One write the account-close sweep issues on the rows of `table` whose `column` names the closing person. */
export interface AccountSweepEdge {
  /** Qualified SQL table name (`schema.table` for a non-public table). */
  table: string;
  /** The persons FK column. */
  column: string;
  /** What the close does to those rows — what the FK's ON DELETE would do on full erasure. */
  action: "delete" | "set null";
}

/**
 * The account close's sweep range, DERIVED from the classification — the
 * write full erasure's FK would make, made by the person id while the
 * person stays:
 *
 * - every `erased_cascade` table on `account` whose FK points straight at
 *   `persons` with CASCADE: the rows are deleted, and the database carries
 *   the transitive children (the same chain full erasure rides). SET NULL
 *   axes on such a table (a staff hand on a candidate row) are not edges:
 *   the person survives the close, so the reference stays;
 * - every `erased_set_null` table's FK straight at `persons` whose account
 *   (the FK's own, else the table's) is `account`: the reference clears and
 *   the row stays (`agreements.person_id`).
 *
 * `erased_in_sweep` and `thread_role` rows are the caller's explicit
 * verbs — they have no FK to derive from.
 */
export function listAccountSweepEdges(
  account: ErasureAccount,
  classification: Record<string, ErasureClassification> = PERSON_ERASURE_CLASSIFICATION,
): AccountSweepEdge[] {
  const edges: AccountSweepEdge[] = [];
  for (const [table, entry] of Object.entries(classification)) {
    for (const fk of entry.erasureFks ?? []) {
      if ((fk.references ?? "persons") !== "persons") continue;
      if (entry.posture === "erased_cascade") {
        if (entry.account !== account || fk.onDelete === "set null") continue;
        edges.push({ table, column: fk.column, action: "delete" });
      } else if (entry.posture === "erased_set_null") {
        if ((fk.account ?? entry.account) !== account || fk.onDelete === "cascade") continue;
        edges.push({ table, column: fk.column, action: "set null" });
      }
    }
  }
  return edges;
}

/** The production inputs (real schema + real classification), for the PR-gate test. */
export function realErasureCoverageInput(migrationsSql: string): ErasureCoverageInput {
  return {
    tables: listSchemaTables(),
    columnsByTable: listSchemaTableColumns(),
    classification: PERSON_ERASURE_CLASSIFICATION,
    migrationsSql,
  };
}

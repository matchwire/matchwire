import { is } from "drizzle-orm";
import { getTableConfig, PgTable } from "drizzle-orm/pg-core";
import * as schema from "./schema";
import { qualifiedTableName } from "./schema-tables";

/**
 * DB-free choke-write coverage check required by ADR-0101 — the coverage-gate
 * pattern (`erasure-coverage.ts` ADR-0092)
 * applied to write discipline: every table owned by a choke point is
 * registered in {@link CHOKE_WRITE_PROTECTION}, and the unit test sweeps the
 * whole apps+packages source tree for a direct `.insert(<table>)` /
 * `.update(<table>)` / `.delete(<table>)` outside the owning module(s). The
 * test runs under `pnpm test` — the PR gate — with no database, so a new
 * bypass of a choke point is unmergeable.
 *
 * Known limits (deliberate, see ADR-0101): the regex detector does not follow
 * aliased imports, destructuring renames, or raw-SQL writes — those stay on
 * review discipline and the real-DB integration suites. This sweep is defense
 * in depth over the ONE structural fact it can check cheaply: the drizzle
 * write verbs always take the table object as their single argument.
 */

export interface ChokeWriteProtection {
  /**
   * Repo-root-relative POSIX path(s) of the module(s) allowed to write the
   * table. Multiple owners are audited, legitimate second paths, never a
   * convenience allowlist.
   */
  owners: readonly string[];
  /** The ADR(s) that lock the choke point. */
  adr: string;
}

/**
 * The ADR-0101 opt-in owner registry: SQL table name → the
 * module(s) allowed to write it. A table joins this map when an ADR routes
 * its writes through a choke point; a new writer of a protected table must
 * be argued in review and added here — otherwise the sweep fails the PR.
 */
export const CHOKE_WRITE_PROTECTION: Record<string, ChokeWriteProtection> = {
  // Consent choke pair grantConsent/withdrawConsent (append-only records).
  consent_records: { owners: ["packages/db/src/consent.ts"], adr: "ADR-0067" },
  // Legal-document acceptance (the consent face's ceremony) flows
  // through the ONE choke recordLegalAcceptance (append-only, human-UI-only).
  legal_acceptances: { owners: ["packages/db/src/legal-acceptance.ts"], adr: "ADR-0201" },
  // The per-material consent stream flows through the material-disclosure
  // choke verbs (setMaterialDisclosurePolicy/grantMaterialShare/
  // withdrawMaterialShare) — never insert rows directly.
  material_consent_records: {
    owners: ["packages/db/src/material-disclosure.ts"],
    adr: "ADR-0159",
  },
  // The person-level disclosure-policy stream (revised ADR-0200)
  // flows through the ONE choke setDisclosurePolicy — the setter appends its
  // row and writes nothing else (non-retroactivity is structural).
  disclosure_policy_records: {
    owners: ["packages/db/src/disclosure-policy.ts"],
    adr: "ADR-0200",
  },
  // The contact-share ledger is written ONLY by contact-share.ts — two grant
  // arms (the milestone seam arm recordContactAutoOpens and the person's own
  // answer recordContactGrantByAnswer, grant_trigger 'request'); no
  // withdrawal verb exists.
  contact_share_records: {
    owners: ["packages/db/src/contact-share.ts"],
    adr: "ADR-0214",
  },
  // Disclosure gate: the pure-function gate leaves two legitimate inline
  // writers — the notification publisher and the material-disclosure choke
  // (grant/auto-open/view/download records, ADR-0159); the interest capture
  // path reaches the table only indirectly, through publishNotification.
  disclosure_events: {
    owners: ["packages/db/src/notifications.ts", "packages/db/src/material-disclosure.ts"],
    adr: "ADR-0067/0159",
  },
  // Notifications flow through the ONE choke point publishNotification.
  notification_deliveries: { owners: ["packages/db/src/notifications.ts"], adr: "ADR-0068" },
  // The dedupe lock ledger is written only inside publishNotification's
  // transaction (the lock and the delivery row must move together).
  notification_dedupe: { owners: ["packages/db/src/notifications.ts"], adr: "ADR-0068" },
  // The kind×channel preference matrix flows through the single writer
  // setNotificationPreference. Absence of a row is the default; rows are
  // explicit overrides only.
  notification_preferences: {
    owners: ["packages/db/src/notification-preferences.ts"],
    adr: "ADR-0068/0101",
  },
  // The person's drafting instruction per moment flows through the single
  // writer setDraftingInstruction (ADR-0235 §4). Absence of a row is the
  // default; a row equal to the default is deleted, never kept.
  drafting_instructions: {
    owners: ["packages/db/src/drafting-instructions.ts"],
    adr: "ADR-0101/0235",
  },
  // Messaging choke points (openThread/postMessage).
  threads: { owners: ["packages/db/src/messaging.ts"], adr: "ADR-0069" },
  // The topic history of a chat moves with `threads.subject_*` in one
  // transaction — the seam writes both.
  thread_topics: { owners: ["packages/db/src/messaging.ts"], adr: "ADR-0069" },
  // The agreement record (terms agreed independently of any job posting)
  // flows through the ONE seam recordAgreement/answerAgreement; the answer's
  // topic move rides the messaging seam's own topic writer.
  agreements: { owners: ["packages/db/src/agreements.ts"], adr: "ADR-0229" },
  // The proposal request (the candidate's "please propose another job") is
  // ONE append-only row through requestProposal; its "open" is a read over
  // the proposal records, never a column another module would write.
  proposal_requests: { owners: ["packages/db/src/proposal-requests.ts"], adr: "ADR-0231" },
  thread_participants: { owners: ["packages/db/src/messaging.ts"], adr: "ADR-0069" },
  messages: { owners: ["packages/db/src/messaging.ts"], adr: "ADR-0069" },
  // matchwire's draft of the person's next reply flows through the single
  // writer setConversationReplyDraft; a draft that stopped standing is never
  // deleted — the next preparation overwrites the (chat, person) row.
  conversation_reply_drafts: {
    owners: ["packages/db/src/conversation-reply-drafts.ts"],
    adr: "ADR-0069/0101",
  },
  // matchwire's draft of the person's note for a job they found themselves flows through the
  // single writer setInterestNoteDraft; nothing
  // deletes a row but its owner's or its job's CASCADE.
  interest_note_drafts: {
    owners: ["packages/db/src/interest-note-drafts.ts"],
    adr: "ADR-0101/0235",
  },
  // The facts a company asked for in a chat flow through the single writer
  // recordConversationAskedFacts; an ask that stopped standing is never
  // deleted — the read decides, and the rows die with their chat, owner and
  // message.
  conversation_asked_facts: {
    owners: ["packages/db/src/conversation-asked-facts.ts"],
    adr: "ADR-0069/0101",
  },
  // Thread workstates flow through the single writer saveThreadWorkstate;
  // every transport reuses that seam module.
  thread_workstates: { owners: ["packages/db/src/thread-workstates.ts"], adr: "ADR-0069" },
  material_requests: { owners: ["packages/db/src/material-requests.ts"], adr: "ADR-0163" },
  // Impression capture goes through recordImpressions / recordImpressionsCore;
  // this entry prevents direct-write bypasses.
  impressions: { owners: ["packages/db/src/impressions.ts"], adr: "ADR-0072" },
  // Job posting lifecycle choke points (create/save/publish/unpublish). The
  // second owner is the occupation merge's repoint (repointOccupationReferences): one raw-SQL
  // UPDATE that rewrites a merged-away occupation
  // number inside posting->'occupations' — the same occupation under a new
  // number, so it bypasses the save choke's version, reindex and lapse on
  // purpose. The regex detector cannot see a raw-SQL write; the row is here
  // so the registry tells the truth about who writes the table. The trigger
  // jobs_first_publication fills `first_published_at` in the same row write.
  jobs: {
    owners: ["packages/db/src/job-posting.ts", "packages/db/src/occupations.ts"],
    adr: "ADR-0082",
  },
  job_versions: { owners: ["packages/db/src/job-posting.ts"], adr: "ADR-0082" },
  // External-publication permission and its history change ONLY through the
  // grant/withdraw choke pair, which bumps the version and appends the history
  // row of the same version in one transaction (ADR-0082).
  // The permission row has a second, audited writer: the publication outbox
  // stamps the two delivery instants (`first_published_at` /
  // `content_updated_at`) that ADR-0082 reserved for the delivery ledger —
  // never mode, version, dates or stop reason.
  job_external_publications: {
    owners: [
      "packages/db/src/job-external-publication.ts",
      "packages/db/src/job-publication-outbox.ts",
    ],
    adr: "ADR-0082/0234",
  },
  job_external_publication_changes: {
    owners: ["packages/db/src/job-external-publication.ts"],
    adr: "ADR-0082",
  },
  // The versioned publication outbox is appended ONLY by its own module
  // (chokes call into it inside their transactions; the deletion tombstone
  // is a trigger, outside the drizzle verbs this sweep sees).
  job_publication_outbox: {
    owners: ["packages/db/src/job-publication-outbox.ts"],
    adr: "ADR-0234",
  },
  // The delivery receipts are written ONLY by their own module, which reads
  // the outbox and never writes it: the receipts' owner is not an owner of
  // the ledger it reconciles against.
  job_publication_deliveries: {
    owners: ["packages/db/src/job-publication-delivery.ts"],
    adr: "ADR-0251",
  },
  // The agent brief is a per-job private document with five free-text fields; getJobBrief/saveJobBrief
  // are the only read/write path.
  job_briefs: { owners: ["packages/db/src/job-briefs.ts"], adr: "ADR-0101" },
  // The organization's registered job conditions: a row exists only classified, and only
  // the choke's verbs write it — the candidate private-conditions posture on the employer side.
  job_conditions: { owners: ["packages/db/src/job-conditions.ts"], adr: "ADR-0167" },
  // Brief version rows are appended ONLY by the real-change arms of the brief's save verbs.
  job_brief_versions: { owners: ["packages/db/src/job-briefs.ts"], adr: "ADR-0101" },
  // Criteria derived from a brief version: one writer module so the (job, brief_version)
  // UNIQUE, the payload parse and the digest short-circuit cannot be routed around.
  // The per-job aspect list is edited one aspect at a time through add/remove, so the duplicate and
  // ceiling rules have exactly one home.
  job_evaluation_forms: { owners: ["packages/db/src/job-evaluation-forms.ts"], adr: "ADR-0101" },
  job_brief_criteria: { owners: ["packages/db/src/job-brief-criteria.ts"], adr: "ADR-0101" },
  // Per-pair criteria judgment reports: the candidate_job_assessments regime — one writer
  // module guarding the pair UNIQUE, the evidence-seating parse and the digest short-circuit.
  job_fit_reports: { owners: ["packages/db/src/job-fit-reports.ts"], adr: "ADR-0101" },
  // The daily LLM spend ledger (ADR-0199): one writer module guarding the (day, lane) UNIQUE and
  // the atomic increment — a second writer would fork the observation's accounting.
  llm_spend_ledger: { owners: ["packages/db/src/llm-spend-ledger.ts"], adr: "ADR-0101" },
  // The per-person daily SMS attempt ledger (ADR-0213): one writer module guarding the
  // (day, person) UNIQUE and the atomic increment — a second writer would fork the cap's
  // accounting the same way it would fork the LLM spend ledger's.
  sms_spend_ledger: { owners: ["packages/db/src/sms-spend-ledger.ts"], adr: "ADR-0101" },
  // For the code-send receipt ledger, the sender's module inserts the row
  // (sms-code-sends.ts); the delivery-status receiver's one write updates the provider
  // columns (sms-delivery.ts) — the sms_deliveries split, mirrored.
  sms_code_sends: {
    owners: ["packages/db/src/sms-code-sends.ts", "packages/db/src/sms-delivery.ts"],
    adr: "ADR-0213",
  },
  // Brief-revision proposals: one writer module guarding the pending partial UNIQUE, the
  // payload parse both directions, and the approve transaction (compose → saveJobBrief → rejudge
  // enqueue) — approval without the choke would bypass the human-decision trail.
  job_brief_revision_proposals: {
    owners: ["packages/db/src/job-brief-revision-proposals.ts"],
    adr: "ADR-0101",
  },
  // Org-wide brief defaults: one writer module guarding the ADR-0146 lint position, the
  // real-change-only version mint, and the zero-fan-out invariant (an org save moves no job's brief).
  organization_brief_defaults: {
    owners: ["packages/db/src/org-brief-defaults.ts"],
    adr: "ADR-0101",
  },
  // Org-defaults version snapshots are appended ONLY by saveOrgBriefDefaults' real-change arm.
  organization_brief_default_versions: {
    owners: ["packages/db/src/org-brief-defaults.ts"],
    adr: "ADR-0101",
  },
  // Per-job staff assignments store owners and interviewers;
  // getJobPeople/saveJobPeople are the only read/write path.
  job_staff_assignments: { owners: ["packages/db/src/job-staff.ts"], adr: "ADR-0101" },
  // Interest/intent capture choke pair recordInterest/saveIntent.
  interests: { owners: ["packages/db/src/interests.ts"], adr: "ADR-0084" },
  availability_signals: { owners: ["packages/db/src/interests.ts"], adr: "ADR-0084" },
  // Candidate availability uses one add/list/delete/copy-week choke point.
  availability_slots: { owners: ["packages/db/src/availability-slots.ts"], adr: "ADR-0101" },
  // The import tray keeps candidate-facing registration/review verbs plus
  // the worker's status transitions live in the one module.
  profile_import_sources: {
    owners: ["packages/db/src/profile-import-sources.ts"],
    adr: "ADR-0101",
  },
  // The employer import tray is org-owned, with job_id as the face discriminator — staff registration/review
  // verbs plus the worker's status transitions live in the one module; the worker has NO write path to the
  // canonical documents (organization_profiles / jobs), enforcing zero automatic confirmation.
  organization_import_sources: {
    owners: ["packages/db/src/organization-import-sources.ts"],
    adr: "ADR-0101",
  },
  // Organization-scoped outbound OAuth connections (Drive/Notion): the one module guards the
  // (org, provider) single-connection replace, the FOR UPDATE that puts the token writes of a
  // refresh in sequence, and keeps token columns out of every UI-bound projection.
  organization_source_connections: {
    owners: ["packages/db/src/organization-source-connections.ts"],
    adr: "ADR-0148",
  },
  // Person-scoped calendar connections (multi-account): the one module guards the
  // (person, provider, external account) upsert-replace, the FOR UPDATE that puts the token
  // writes of a refresh in sequence, and keeps token columns out of every UI-bound projection.
  person_calendar_connections: {
    owners: ["packages/db/src/person-calendar-connections.ts"],
    adr: "ADR-0169",
  },
  // candidate-suggestions.ts owns every write of the "Requests for you" answer rows — the person's own
  // answers (dismissSuggestion) and the coordinator's `written` records (recordWrittenFacts from the profile
  // save, which the seat's inline line rides too). The suggestions themselves are read-time derived and
  // never stored.
  suggestion_dismissals: {
    owners: ["packages/db/src/candidate-suggestions.ts"],
    adr: "ADR-0101",
  },
  // dismissFrameConsultation is the single writer of frame-consultation responses (the cards themselves are
  // read-time derived, never stored — the suggestion_dismissals posture).
  frame_consultation_dismissals: {
    owners: ["packages/db/src/frame-consultation.ts"],
    adr: "ADR-0101",
  },
  // respondToAsk is the single writer of next action responses (the asks themselves are read-time derived,
  // never stored — the employer edition of the suggestion_dismissals posture).
  employer_ask_responses: {
    owners: ["packages/db/src/employer-asks.ts"],
    adr: "ADR-0101",
  },
  // The delegation choke point keeps grant/revoke as human-UI-only verbs; the coordinator's slot arm records
  // each answered slot through the same choke's consume verb (ADR-0109).
  candidate_standing_delegations: {
    owners: ["packages/db/src/standing-delegations.ts"],
    adr: "ADR-0109",
  },
  delegation_consumptions: {
    owners: ["packages/db/src/standing-delegations.ts"],
    adr: "ADR-0109",
  },
  // The reply assistance consent choke point: consenting and stopping are the person's acts, on the screen
  // or through their connected AI. The settings switch and `set_reply_draft_setting` grant and stop, and
  // the reply box's draft request asks and, when the person agrees at the chat's notice, grants. The
  // message seam and the preparation job only read it (ADR-0281).
  reply_assist_consents: {
    owners: ["packages/db/src/reply-assist-consent.ts"],
    adr: "ADR-0281",
  },
  // The private-conditions choke point owns the condition rows; the rows are the person's own screening
  // rulebook and never reach a company-facing surface (ADR-0093 assumption 8, compile lane ADR-0167).
  candidate_private_conditions: {
    owners: ["packages/db/src/private-conditions.ts"],
    adr: "ADR-0101",
  },
  // The compile residues share the private-conditions choke point — they are written in the same
  // classification transaction and carry the same disclosure line.
  condition_compile_residues: {
    owners: ["packages/db/src/private-conditions.ts"],
    adr: "ADR-0101",
  },
  // The candidate refusal deny list (ADR-0137) gates
  // matching in both directions; add is human-UI or the person's agent
  // (add_refusal), revoke stays human-UI-only, and only the refusal choke
  // module writes the rows either way.
  candidate_refusals: {
    owners: ["packages/db/src/candidate-refusals.ts"],
    adr: "ADR-0137",
  },
  // Rejecting a suggested organization: the suggestions
  // are read-time derived and never stored, only the declined pair lands —
  // the same module that handles confirmation writes it, so the two answers
  // cannot drift apart.
  candidate_refusal_suggestion_dismissals: {
    owners: ["packages/db/src/candidate-refusals.ts"],
    adr: "ADR-0137",
  },
  // The organization's declared known names: the choke owns the
  // per-org cap, the spelling-key folding, and the official-name no-op — a
  // direct insert could overrun the bound every matching probe relies on.
  organization_known_names: {
    owners: ["packages/db/src/org-known-names.ts"],
    adr: "ADR-0203",
  },
  // Reasoned decline suppressions (ADR-0137): register/release/supersede AND
  // the two content-change lapse verbs all live in the one choke module —
  // the profile/posting chokes call its lapse cores, never the table.
  match_declines: {
    owners: ["packages/db/src/match-declines.ts"],
    adr: "ADR-0137",
  },
  // The match-card seam (ADR-0235) is the writer: the draw
  // (`match-round.ts`) appends a round under the per-person lock beside its
  // exposure log and first stamps `released_at` on the person's own expired
  // rows; the answer and the sweep (`match-cards.ts`) stamp the closing
  // columns — a direct write could put out a card without its impression or
  // close one without its instant.
  match_cards: {
    owners: ["packages/db/src/match-cards.ts", "packages/db/src/match-round.ts"],
    adr: "ADR-0235",
  },
  // Precomputed rankings: one writer module guarding the whole-source
  // replace transaction, the row parse, the set rules (distinct counterparts,
  // ranks a permutation) and the organization resolved from the job — a direct
  // insert could mis-attribute a row or leave a stale counterpart standing.
  match_rankings: { owners: ["packages/db/src/match-rankings.ts"], adr: "ADR-0072" },
  // Outcome capture is emitted by interest capture, the candidacy machine
  // (typed capture mapping) AND the agreement seam's proposal answer (the
  // mutual interest terms independent of any posting establish) — three
  // declared writers.
  match_outcomes: {
    owners: [
      "packages/db/src/interests.ts",
      "packages/db/src/candidacies.ts",
      "packages/db/src/agreements.ts",
    ],
    adr: "ADR-0084/0089/0229",
  },
  // The implicit Stage1 requisition (candidacies) + the explicit lifecycle
  // writer (pipeline) are the two declared paths.
  requisitions: {
    owners: ["packages/db/src/candidacies.ts", "packages/db/src/pipeline.ts"],
    adr: "ADR-0089",
  },
  erased_selection_counts: {
    owners: ["packages/db/src/erased-selection-counts.ts"],
    adr: "ADR-0092",
  },
  candidacies: { owners: ["packages/db/src/candidacies.ts"], adr: "ADR-0089" },
  candidacy_transitions: { owners: ["packages/db/src/candidacies.ts"], adr: "ADR-0089" },
  // The decision-record ledger rides the deciding verb's own transaction
  // (the match_declines/ADR-0137 riding style): record and decision commit or
  // roll back together. The single write core is candidacies.ts's
  // appendCandidacyDecisionRecord; two deciding chokes compose it — the
  // candidacy machine's doc arm (transitionCandidacy) and the post-interview
  // verdict verb (recordInterviewVerdict in interview-slots.ts) —
  // so the owner module stays the ONE direct writer.
  candidacy_decision_records: {
    owners: ["packages/db/src/candidacies.ts"],
    adr: "ADR-0089/0137",
  },
  // The interview scheduling seam keeps employer and candidate response verbs
  // in one writer module, across person- and organization-scoped choke points.
  // candidacies.ts is the ONE audited second writer (the requisitions precedent):
  // transitionCandidacy's offered/accepted entry stamps `employer_verdict = 'passed'` on the
  // completed, unverdicted confirmed slot in the SAME transaction so the result pair always
  // closes on the slot row; every other slot write stays in interview-slots.ts.
  interview_slots: {
    owners: ["packages/db/src/interview-slots.ts", "packages/db/src/candidacies.ts"],
    adr: "ADR-0089/0101",
  },
  // The confirmation ledger (one row per candidacy's first confirm) is
  // appended ONLY inside the confirm choke's transaction — capture and
  // product fact move together; interview-confirmations.ts is read-only over it.
  interview_confirmations: {
    owners: ["packages/db/src/interview-slots.ts"],
    adr: "ADR-0064/0101",
  },
  // Employment tenure rows are written by the candidacy machine only (the
  // hire transition); pipeline.ts reads them but never writes.
  employments: { owners: ["packages/db/src/candidacies.ts"], adr: "ADR-0066/0089" },
  // One row per organization holding the company profile (intro/facts/links);
  // the profile choke pair in the one module is the only read/write path.
  organization_profiles: {
    owners: ["packages/db/src/company-profile.ts"],
    adr: "ADR-0101",
  },
  // Org profile + membership choke points; staff invitation acceptance and
  // verified-IdP SSO JIT provisioning are the audited second and third
  // membership writers. The trigger jobs_first_publication (ADR-0082) records
  // the organization's first market publication; no module writes those columns.
  organizations: { owners: ["packages/db/src/org.ts"], adr: "ADR-0091" },
  org_memberships: {
    owners: [
      "packages/db/src/org.ts",
      "packages/db/src/staff-invitations.ts",
      "packages/db/src/staff-sso.ts",
    ],
    adr: "ADR-0091",
  },
  // Staff invitations: invite/accept/revoke live in the one
  // module; full erasure clears the invitations addressed to the erased
  // person's email (delete-person.ts) — the audited second writer.
  org_staff_invitations: {
    owners: ["packages/db/src/staff-invitations.ts", "packages/db/src/delete-person.ts"],
    adr: "ADR-0186",
  },
  // Self-serve org signup ledger: application, completion, purge, and the
  // erasure sweep edge all live in the one owning module.
  org_signup_requests: { owners: ["packages/db/src/org-signup.ts"], adr: "ADR-0120" },
  // Phone verification ledger: start/resend/verify/cancel/purge
  // all live in the one owning module (the org_signup_requests posture).
  phone_verification_requests: {
    owners: ["packages/db/src/phone-verification.ts"],
    adr: "ADR-0213",
  },
  // Staff auth realm (ADR-0186): better-auth writes these tables through its
  // drizzle adapter, a channel this regex sweep cannot see (ADR-0101) — the
  // entries below close only the DIRECT drizzle channel to the audited
  // writers. The user+credential mint core is mintStaffCredentialAccount in
  // org.ts; the operator CLIs (`bootstrap-admin`, `seed-acceptance`) compose
  // through it (src/scripts/ is outside the sweep by design, but the CLIs
  // still write via the owner module — the occupations posture). The
  // password choke releases requirePasswordChange — the registry's first
  // owner outside packages/db.
  staff_auth_users: {
    owners: ["packages/db/src/org.ts", "apps/web/app/auth/staff-actions.server.ts"],
    adr: "ADR-0186",
  },
  staff_auth_accounts: { owners: ["packages/db/src/org.ts"], adr: "ADR-0186" },
  // The connection revoke stamps the member's MCP OAuth grants `revoked` and
  // the daily purge deletes them, both in this one module.
  staff_auth_oauth_access_tokens: {
    owners: ["packages/db/src/oauth-tokens.ts"],
    adr: "ADR-0186",
  },
  staff_auth_oauth_consents: { owners: ["packages/db/src/oauth-tokens.ts"], adr: "ADR-0186" },
  // The 1.7 refresh tokens: the revoke stamps and the purge
  // deletes them in the same module as the access tokens.
  staff_auth_oauth_refresh_tokens: {
    owners: ["packages/db/src/oauth-tokens.ts"],
    adr: "ADR-0186",
  },
  // better-auth inserts a row for each signed client assertion that it accepts;
  // the daily purge deletes the row after the assertion has expired.
  staff_auth_oauth_client_assertions: {
    owners: ["packages/db/src/oauth-tokens.ts"],
    adr: "ADR-0186",
  },
  // Adapter-only tables — zero direct writers: an empty owner list makes ANY
  // new direct write a sweep failure.
  staff_auth_sessions: { owners: [], adr: "ADR-0186" },
  staff_auth_verifications: { owners: [], adr: "ADR-0186" },
  staff_auth_two_factors: { owners: [], adr: "ADR-0186" },
  staff_auth_passkeys: { owners: [], adr: "ADR-0186" },
  staff_auth_oauth_clients: { owners: [], adr: "ADR-0186" },
  staff_auth_oauth_resources: { owners: [], adr: "ADR-0186" },
  staff_auth_oauth_client_resources: { owners: [], adr: "ADR-0186" },
  staff_auth_sso_providers: { owners: [], adr: "ADR-0186" },
  // Candidate auth realm: the same posture as the staff realm above,
  // applied after its own writer census — registration closes the DIRECT
  // drizzle channel to the audited writers; the better-auth adapter channel
  // stays outside the sweep. Owners outside packages/db are registered at
  // their real addresses (ADR-0186): the sign-in claim links the auth user to
  // its person (session.server.ts), the account flows write verification
  // tokens and the user row (candidate-actions /
  // welcome-claim / oauth-continuation — the deep-link row parked behind an
  // OAuth state), and phone verification writes the user's phone columns
  // and clears its second factor. `seed-acceptance.ts` inserts into this
  // realm directly, but src/scripts/ is outside the sweep by design
  // (ADR-0101) — an instance of that standing exclusion, not a seat and not
  // an exception: no compose verb exists for the candidate realm to route it
  // through (the staff realm's mintStaffCredentialAccount has no twin).
  candidate_auth_users: {
    owners: [
      "packages/db/src/phone-verification.ts",
      "apps/web/app/auth/candidate-actions.server.ts",
      "apps/web/app/session.server.ts",
    ],
    adr: "ADR-0186",
  },
  candidate_auth_two_factors: {
    owners: ["packages/db/src/phone-verification.ts"],
    adr: "ADR-0186",
  },
  candidate_auth_verifications: {
    owners: [
      "apps/web/app/auth/candidate-actions.server.ts",
      "apps/web/app/auth/oauth-continuation.server.ts",
      "apps/web/app/auth/welcome-claim.server.ts",
    ],
    adr: "ADR-0186",
  },
  // Account close deletes the person's MCP OAuth grants in one transaction;
  // the connection revoke stamps them `revoked` and the daily purge deletes
  // them (the staff_auth_oauth_* split, mirrored).
  candidate_auth_oauth_access_tokens: {
    owners: ["packages/db/src/oauth-tokens.ts"],
    adr: "ADR-0186",
  },
  candidate_auth_oauth_consents: { owners: ["packages/db/src/oauth-tokens.ts"], adr: "ADR-0186" },
  candidate_auth_oauth_refresh_tokens: {
    owners: ["packages/db/src/oauth-tokens.ts"],
    adr: "ADR-0186",
  },
  // better-auth inserts a row for each signed client assertion that it accepts;
  // the daily purge deletes the row after the assertion has expired.
  candidate_auth_oauth_client_assertions: {
    owners: ["packages/db/src/oauth-tokens.ts"],
    adr: "ADR-0186",
  },
  // Adapter-only tables — zero direct writers (the staff realm's posture).
  candidate_auth_accounts: { owners: [], adr: "ADR-0186" },
  candidate_auth_sessions: { owners: [], adr: "ADR-0186" },
  candidate_auth_passkeys: { owners: [], adr: "ADR-0186" },
  candidate_auth_oauth_clients: { owners: [], adr: "ADR-0186" },
  candidate_auth_oauth_resources: { owners: [], adr: "ADR-0186" },
  candidate_auth_oauth_client_resources: { owners: [], adr: "ADR-0186" },
  // Verification annotations are appended by the ONE promotion choke point.
  verification_annotations: { owners: ["packages/db/src/verification.ts"], adr: "ADR-0096" },
  // Person identity: profile choke points create/update; the erasure sweep
  // deletes; the phone columns are written only by verification consume /
  // promote / delete (phone-verification.ts); the occupation
  // merge's repoint (repointOccupationReferences) rewrites a
  // merged-away occupation number inside resume->'desiredOccupations' in one
  // raw-SQL UPDATE — the same occupation under a new number, so it bypasses
  // the profile choke's version and lapse on purpose (the regex detector
  // cannot see a raw-SQL write; the row is here so the registry tells the
  // truth about who writes the table).
  persons: {
    owners: [
      "packages/db/src/candidate-profile.ts",
      "packages/db/src/delete-person.ts",
      "packages/db/src/phone-verification.ts",
      "packages/db/src/occupations.ts",
    ],
    adr: "ADR-0064/0092",
  },
  // Profile history: every version row is appended by the profile
  // choke's save arms, and the candidate close's identity reset rewrites the
  // history to version 1 — one module, both directions.
  profile_versions: { owners: ["packages/db/src/candidate-profile.ts"], adr: "ADR-0064/0101" },
  // The issuer trust registry: upsert/remove live in the one
  // module. Kept as the dormant vessel ADR-0096 designed: the
  // curation surface (the organization admin's settings page with its MCP
  // mirror) and the presentation surface ship together once the product
  // canon names a scene for external credentials; until then the seat guards
  // the channel a future caller will reach for.
  trusted_issuers: { owners: ["packages/db/src/trusted-issuers.ts"], adr: "ADR-0101" },
  // The restricted-schema attribute store: kept as the ADR-0064 §6
  // vessel. Its one intended writer is a future choke function for
  // the person's consent-backed self-declaration; until that module exists
  // the empty owner list makes ANY direct write a sweep failure.
  "restricted.protected_attributes": { owners: [], adr: "ADR-0064" },
  // Per-section embeddings: the rag reindexer rebuilds them, and
  // the two erasure verbs (full erasure, candidate close) delete the
  // person's rows. The reindexer imports the table under an alias
  // (`chunks as chunksTable`), which the regex detector cannot follow —
  // ADR-0101's stated limit — so the owner seat is the writer ledger and
  // the sweep's reach over the rag path is proved with the bare name.
  chunks: {
    owners: [
      "packages/rag/src/reindex.ts",
      "packages/db/src/candidate-account.ts",
      "packages/db/src/delete-person.ts",
    ],
    adr: "ADR-0101",
  },
  // Person-axis endpoint CRUD choke points, plus the delivery-side breaker
  // writer (consecutive_failures / auto_disabled_at). The job axis's two
  // tables are the EE module's writers' and have no core owner.
  person_webhook_endpoints: {
    owners: [
      "packages/db/src/person-webhook-endpoints.ts",
      "packages/db/src/person-webhook-delivery.ts",
    ],
    adr: "ADR-0106",
  },
  // Person-axis webhook attempt log: the channel fan-out inserts rows; the
  // worker-side outcome module updates attempt state and the endpoint
  // breaker.
  person_webhook_deliveries: {
    owners: [
      "packages/db/src/person-webhook-channel.ts",
      "packages/db/src/person-webhook-delivery.ts",
    ],
    adr: "ADR-0106",
  },
  // For the email attempt log, the channel fan-out and digest anchor insert
  // rows (email-channel.ts); the worker-side outcome module updates attempt
  // state (email-delivery.ts) — the person_webhook_deliveries split, mirrored.
  email_deliveries: {
    owners: ["packages/db/src/email-channel.ts", "packages/db/src/email-delivery.ts"],
    adr: "ADR-0106",
  },
  // For the SMS attempt log, the channel fan-out inserts rows
  // (sms-channel.ts); the worker-side outcome module updates attempt state
  // (sms-delivery.ts) — the email_deliveries split, mirrored.
  sms_deliveries: {
    owners: ["packages/db/src/sms-channel.ts", "packages/db/src/sms-delivery.ts"],
    adr: "ADR-0106",
  },
  // Provider bounce/complaint suppression ledger: the hash-only upsert and
  // the send paths' pre-flight read both live in the one owning module.
  email_suppressions: { owners: ["packages/db/src/email-suppression.ts"], adr: "ADR-0124" },
  // For Web Push device registrations, panel verbs live in the subscription module; the worker-side outcome
  // module stamps disabled_at/last_used_at when 410/404 responses invalidate a subscription.
  push_subscriptions: {
    owners: ["packages/db/src/push-subscriptions.ts", "packages/db/src/push-delivery.ts"],
    adr: "ADR-0068/0106",
  },
  // For the push attempt log, the channel fan-out and digest push arm insert
  // rows (push-channel.ts); the worker-side outcome module updates state.
  push_deliveries: {
    owners: ["packages/db/src/push-channel.ts", "packages/db/src/push-delivery.ts"],
    adr: "ADR-0106",
  },
  // Only recordAgentActivityEventsIfNew writes these events. Both the daily
  // run and an event for one person reach it through scanCandidateAgentPerson.
  // When a job is published, runCandidateAgentJobFan calls the writer directly.
  agent_activity_events: {
    owners: ["packages/db/src/agent-activity.ts"],
    adr: "ADR-0064/0101",
  },
  // The candidate agent's assessment. ONE writer module so
  // the pair UNIQUE, the payload parse and the digest short-circuit cannot be
  // routed around — the worker pipeline calls the seam, never the table.
  candidate_job_assessments: {
    owners: ["packages/db/src/candidate-job-assessments.ts"],
    adr: "ADR-0101/0111",
  },
  // Evaluation-request lifecycle choke points:
  // requestEvaluation/cancelEvaluationRequest — the ONE writer module.
  evaluation_requests: {
    owners: ["packages/db/src/evaluation-requests.ts"],
    adr: "ADR-0101",
  },
  evaluation_request_items: {
    owners: ["packages/db/src/evaluation-requests.ts"],
    adr: "ADR-0101",
  },
  // Colleague evaluations: save/update live in the one module.
  candidate_evaluations: { owners: ["packages/db/src/evaluations.ts"], adr: "ADR-0101" },
  // Talent pools: pool CRUD, membership add/remove, and the
  // reasoned-decline pool mint all live in the one module.
  talent_pools: { owners: ["packages/db/src/talent-pools.ts"], adr: "ADR-0101" },
  talent_pool_members: { owners: ["packages/db/src/talent-pools.ts"], adr: "ADR-0101" },
  // The one table of occupations has six write cores, all in
  // occupations.ts: the import's upsert (upsertOccupationVocabulary, whose
  // only caller is the `import-occupations` CLI — src/scripts/ is outside
  // the sweep by design, so the module owns the table and the CLI composes
  // through it), the embedding fill (reembedOccupations, driven by the rag
  // seed CLI and the nightly tidy), the tidied mark
  // (markOccupationNormalized, once per row), the row a typed word
  // becomes (createOccupationFromText — the web route's action and
  // the MCP write tools' `{ name }`-only elements), the nightly delete of
  // the user-added rows nothing references (sweepUnreferencedOccupations — the
  // `occupation:sweep_unreferenced` task's only statement)
  // and the merge's delete of the row whose references were just repointed
  // (repointOccupationReferences — the same transaction as the
  // persons/jobs rewrite above).
  occupations: { owners: ["packages/db/src/occupations.ts"], adr: "ADR-0102/0101" },
  // The near-duplicate merge's ledger (ADR-0237 Decision 5): one
  // INSERT per fold, inside `mergeOccupationPair`'s transaction beside the
  // repoint. The nightly stage in @matchwire/jobs only calls the choke.
  occupation_merges: { owners: ["packages/db/src/occupations.ts"], adr: "ADR-0237" },
  // The harvested skill-term aggregate is global collector data; its write
  // choke is recountPersonTerms in term-aggregates.ts, inside every write that
  // changes a stored profile.
  skill_terms: {
    owners: ["packages/db/src/term-aggregates.ts"],
    adr: "ADR-0155/0101",
  },
  // The harvested company-name aggregate mirrors skill_terms, choke included.
  company_terms: {
    owners: ["packages/db/src/term-aggregates.ts"],
    adr: "ADR-0155/0101",
  },
  // The harvested certificate-name aggregate mirrors skill_terms, choke
  // included.
  cert_terms: {
    owners: ["packages/db/src/term-aggregates.ts"],
    adr: "ADR-0155/0101",
  },
  // The public-job skill vocabulary (ADR-0242) is the job-side sibling of
  // skill_terms: chokes are recountJobSkillTerms (inside the publish /
  // unpublish / published-save transactions) and rebuildJobSkillTerms (the
  // full walk that tests use), both in term-aggregates.ts.
  job_skill_terms: {
    owners: ["packages/db/src/term-aggregates.ts"],
    adr: "ADR-0242/0155",
  },
};

/**
 * SQL table name (qualified like `listSchemaTables()`) → drizzle export
 * identifier in `src/schema.ts`, derived by reflection so a table rename
 * updates the detector automatically — and a stale registry key stops
 * resolving, which fails the gate.
 */
export function listTableExportNames(): Record<string, string> {
  const names: Record<string, string> = {};
  for (const [exportName, value] of Object.entries(schema)) {
    if (is(value, PgTable)) {
      const config = getTableConfig(value);
      names[qualifiedTableName(config.name, config.schema)] = exportName;
    }
  }
  return names;
}

/**
 * Registry keys that no longer resolve to a `src/schema.ts` table (a rename
 * or drop must update {@link CHOKE_WRITE_PROTECTION}). Empty = clean.
 */
export function findStaleProtectionKeys(
  protection: Record<string, ChokeWriteProtection>,
  exportNames: Record<string, string>,
): string[] {
  return Object.keys(protection)
    .filter((table) => exportNames[table] === undefined)
    .sort();
}

/**
 * Sweep scope: application and package source only. Tests,
 * the db / rag / web test harnesses, db bootstrap/seed scripts and the e2e
 * app are out of scope. Build output never arrives: the walk that lists the
 * paths does not descend into it. Paths are repo-root-relative POSIX.
 */
export function isSweepTarget(path: string): boolean {
  if (!/^(?:apps\/[^/]+\/(?:app|src)|packages\/[^/]+\/src)\/.+\.tsx?$/.test(path)) {
    return false;
  }
  if (/\.test\.tsx?$/.test(path)) return false;
  if (path.startsWith("apps/web-e2e/")) return false;
  if (path.startsWith("packages/db/src/testing/")) return false;
  // The golden-retrieval harness is test-only seeding imported by the suite
  // and baseline updater, so it has the same exclusion as the db harness.
  if (path.startsWith("packages/rag/src/testing/")) return false;
  // The apps/web vitest harness dir (globalSetup + shared route-test
  // fixtures such as the derived-filled walk): imported only by
  // *.integration.test.ts suites — the same class as the db/rag harnesses.
  if (path.startsWith("apps/web/app/testing/")) return false;
  // This test-only world owns its template clone; writes here initialize its
  // fixture, while subsequent actions use real MCP (ADR-0224).
  if (path === "apps/backend/src/testing/quality-world.ts") return false;
  if (path.startsWith("packages/db/src/scripts/")) return false; // bootstrap/seed
  return true;
}

type ChokeWriteVerb = "insert" | "update" | "delete";

export interface SourceFile {
  /** Repo-root-relative POSIX path. */
  path: string;
  content: string;
}

export interface ChokeWriteViolation {
  file: string;
  table: string;
  verb: ChokeWriteVerb;
  line: number;
}

/**
 * Sweep `sources` for direct drizzle writes to protected tables outside
 * their owning module(s). Matches only calls whose single argument is the
 * protected table identifier itself (optionally `schema.`-qualified), so
 * `createHash().update(data)` / `Map#delete(key)` cannot match structurally.
 * Empty result = every write goes through its choke point.
 */
export function findChokeWriteViolations(
  sources: readonly SourceFile[],
  protection: Record<string, ChokeWriteProtection>,
  exportNames: Record<string, string>,
): ChokeWriteViolation[] {
  const detectors: { table: string; owners: Set<string>; pattern: RegExp }[] = [];
  for (const [table, entry] of Object.entries(protection)) {
    const exportName = exportNames[table];
    // Unresolvable keys are reported by findStaleProtectionKeys, not here.
    if (exportName === undefined) continue;
    detectors.push({
      table,
      owners: new Set(entry.owners),
      pattern: new RegExp(
        `\\.(insert|update|delete)\\(\\s*(?:schema\\.)?${exportName}\\s*\\)`,
        "g",
      ),
    });
  }

  const violations: ChokeWriteViolation[] = [];
  for (const source of sources) {
    for (const detector of detectors) {
      if (detector.owners.has(source.path)) continue;
      for (const match of source.content.matchAll(detector.pattern)) {
        violations.push({
          file: source.path,
          table: detector.table,
          verb: match[1] as ChokeWriteVerb,
          line: source.content.slice(0, match.index).split("\n").length,
        });
      }
    }
  }
  return violations.sort(
    (a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.table.localeCompare(b.table),
  );
}

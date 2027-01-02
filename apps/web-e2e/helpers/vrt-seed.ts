import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  addCandidateRefusal,
  createImportSources,
  EMBEDDING_DIMENSIONS,
  getCandidateProfile,
  getDb,
  getMaterialDisclosureOverviewForPerson,
  grantConsent,
  listImportSources,
  MATCH_ROUND_SURFACE,
  recordImpressions,
  recordInterest,
  saveCandidateProfile,
  setMaterialDisclosurePolicy,
  upsertJobBriefCriteria,
  upsertJobFitReport,
} from "@matchwire/db";
import {
  CORE_CANDIDATE_OAUTH_SCOPES,
  CORE_EMPLOYER_OAUTH_SCOPES,
  ENTRY_SECTIONS_ORDER,
  hasStoredImportOriginal,
  importEntryKey,
  type ImportFragment,
  importFragmentWriteSchema,
  CANDIDATE_PROFILE_VERSION,
  COMPANY_PROFILE_VERSION,
  JOB_POSTING_VERSION,
} from "@matchwire/schema";
import {
  type ScenePerson,
  seedApplicationWithSlot,
  seedMutualScene,
  seedProfileWork,
  seedReportState,
  seedScenePublishedJob,
  seedConversationScene,
} from "./candidate-seed";
import { E2E_DATABASE_URL, withDb } from "./db";
import { signedConsentQuery } from "./oauth-consent-query";
import { E2E_EMBEDDING_MODEL, embeddingFor } from "./embeddings";
import { warmMatches } from "./matches";
import { E2E_STAFF_PASSWORD_HASH } from "./session";
import { vrtCandidateSlotScene, vrtClockYearInstant, vrtDayAnchor } from "./vrt-clock";
import {
  VRT_FIND_CRITERIA_PAYLOAD,
  VRT_FIND_FIT_BRIEF_VERSION,
  VRT_FIND_FIT_GENERATED_AT,
  VRT_FIND_FIT_PAYLOAD,
} from "./vrt-fit-seed";
import {
  VRT_MARKET_LOCATION,
  VRT_MARKET_ORGS,
  VRT_MARKET_REPLY_PLAN,
  VRT_MARKET_REPLY_RECIPIENT_IDS,
  VRT_SEARCH_SEEKER_FLOOR_JPY,
  vrtMarketPostings,
  vrtMarketReplyPosting,
  vrtMarketReplyThreadId,
} from "./vrt-market-seed";
import {
  VRT_LEGAL_PRIVACY_URL,
  VRT_LEGAL_SUPERSEDED_VERSION,
  VRT_LEGAL_TERMS_URL,
  VRT_LEGAL_VERSION,
} from "./vrt-legal";
import {
  ensureVrtBucket,
  headVrtObject,
  putVrtObject,
  VRT_ORIGINAL_PDF,
  vrtThumbnailPng,
} from "./vrt-storage";
import { seedThreadWorkstate } from "./workstate-seed";

/**
 * Deterministic VRT world. Raw SQL, fixed strings, fixed ids because URLs are
 * part of the shot identity, and relative backdating (`now() - interval`) so
 * relative labels stay stable across days. The absolute dates that remain are masked per
 * page in tests/vrt/pages.vrt.spec.ts. This deliberately does not reuse
 * seed-acceptance: that script follows development acceptance needs, while
 * the VRT baseline must move only when the product moves.
 */

/**
 * The URL token of the seeded pending invitation vrt-invitee-2 (evaluator): the
 * acceptance page `/org/invite?token=<token>` resolves it to the fixed organization /
 * role / address line, so its two VRT faces (live and invalid) render from
 * the seed alone. The row keeps no seal — the members page never copies it.
 */
export const VRT_INVITE_TOKEN = "vrt-invite-token-2";
export const VRT_STAFF_EMAIL = "vrt-staff@example.com";
export const VRT_STAFF_NAME = "Taro Test";

/**
 * The staff world's FIXED organization id. The /org/profile shot prints it ("ID: …"),
 * and on the 390px projects a run-random UUID wraps a run-dependent number of
 * lines — a HEIGHT change every element below inherits, which a mask cannot
 * absorb (masks track boxes, not layout shift). A fixed id
 * makes the render deterministic, so the shot needs no mask at all.
 */
const VRT_ORG_ID = "00000000-0000-4000-8000-000000000001";

/** Fixed page ids — the VRT URLs are stable across runs by construction. */
export const VRT_JOB_FULL_ROOM_ID = "00000000-0000-4000-8000-000000000101";
export const VRT_JOB_ASK_ID = "00000000-0000-4000-8000-000000000102";
/** The home board's preparing group needs a draft that is never published. */
const VRT_JOB_DRAFT_ID = "00000000-0000-4000-8000-000000000103";
/** The advance decision detail's stable URL identity (/org/decisions/advance/<id>). */
export const VRT_ADVANCE_CANDIDACY_ID = "00000000-0000-4000-8000-000000000104";
/** The post-interview decision detail's stable URL identity: Hanako's interviewing candidacy. */
export const VRT_INTERVIEW_CANDIDACY_ID = "00000000-0000-4000-8000-000000000107";
/** The thread shot's stable URL identity (/messages/<id>). */
export const VRT_THREAD_ID = "00000000-0000-4000-8000-000000000201";
/** The reply decision's stable URL identity (/org/decisions/reply/<id>) — the candidate spoke last. */
export const VRT_REPLY_THREAD_ID = "00000000-0000-4000-8000-000000000202";
/** The agreed-terms chat: Jiro × job2, whose topic became the agreement. */
export const VRT_AGREED_THREAD_ID = "00000000-0000-4000-8000-000000000203";
/** Saburo Kato accepted one slot for job2 in the schedule decision. */
export const VRT_SCHEDULE_CANDIDACY_ID = "00000000-0000-4000-8000-000000000105";
/** A completed evaluation request addressed to the VRT staff member. */
export const VRT_EVAL_REQUEST_ID = "00000000-0000-4000-8000-000000000301";
/** The evaluated candidate of that request — the “Details” SlideOver's `?open=`. */
export const VRT_EVAL_CANDIDATE_ID = "00000000-0000-4000-8000-000000000302";
/**
 * Fixed person ids for the staff world's other two candidates:
 * they render ANONYMOUSLY on the match/mutual bands, and the pseudonymous
 * handle derives from `persons.id` — a random id would move those pixels on
 * every seed run, which is exactly the nondeterminism VRT exists to forbid.
 */
const VRT_MATCH_CANDIDATE_HANA_ID = "00000000-0000-4000-8000-000000000303";
/** The matched candidate: one standing match card on job1 for the staff viewer's home and Decisions. */
const VRT_MATCHED_CANDIDATE_ID = "00000000-0000-4000-8000-000000000307";
const VRT_MATCH_CARD_ID = "00000000-0000-4000-8000-000000000308";
const VRT_MUTUAL_CANDIDATE_YUI_ID = "00000000-0000-4000-8000-000000000304";
/** job1's known-people row (D-066): interested from search, never shown by the engine, no proposal yet. */
const VRT_SEARCH_CANDIDATE_SORA_ID = "00000000-0000-4000-8000-000000000306";
/** Jiro's doc-decided candidacy on job1: the ledger row's anchor — its handoff appears on the evaluation detail page. */
const VRT_DOC_DECIDED_CANDIDACY_ID = "00000000-0000-4000-8000-000000000106";

/**
 * Staff MCP consent-screen fixtures: the signed authorize query
 * `/org/oauth/consent` renders from (URL identity, signed under the lane's
 * staff secret the way the authorize endpoint signs it), plus the
 * fixed client the grant names — the staff-realm twin of the candidate
 * chapter's VRT_CONSENT_QUERY. The name "Claude" matches the mock's
 * canonical client; the redirect URI is what the host beside the title is
 * read from. The expiry derives from the run clock (ADR-0140) — the page
 * needs only "in the future", and the surface never renders it.
 */
const VRT_ORG_CONSENT_CLIENT_ID = "vrt-org-consent-client";
const VRT_ORG_CONSENT_REDIRECT_URI = "https://claude.ai/api/mcp/auth_callback";
export const VRT_ORG_CONSENT_QUERY = signedConsentQuery("staff", {
  clientId: VRT_ORG_CONSENT_CLIENT_ID,
  redirectUri: VRT_ORG_CONSENT_REDIRECT_URI,
  scopes: [...CORE_EMPLOYER_OAUTH_SCOPES, "offline_access"],
});

/** The captured staff session (global-setup.vrt.ts writes it, tests read it). */
export const VRT_STORAGE_STATE = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  ".auth",
  "vrt-staff.json",
);

/**
 * The staff world's evaluator seat: Shiro Ito, the interview-origin evaluator
 * seeded below, holds an `evaluator` membership so the VRT lane can open the
 * evaluator's `/org/decisions` — the one staff face that differs by role
 * (D-191). An existing person takes the seat, never a new one (`/report` and
 * the brief count organization-wide persons).
 */
export const VRT_EVALUATOR_EMAIL = "vrt-interviewer-1@example.com";
export const VRT_EVALUATOR_NAME = "Shiro Ito";
export const VRT_EVALUATOR_STORAGE_STATE = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  ".auth",
  "vrt-evaluator.json",
);

const RESUME = (name: string): string =>
  JSON.stringify({ schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name } });

/** Statutory-complete posting (the job-posting integration `publishable` shape). */
const FULL_POSTING = JSON.stringify({
  schemaVersion: JOB_POSTING_VERSION,
  title: "Product Engineer",
  description: "Help us grow an AI-native talent marketplace.",
  // The recruiting entity's address and contact complete the external
  // readiness: job1's brief shows the unpublished face with the listing
  // button enabled, and its public listing preview carries both rows.
  hiringOrganization: {
    name: "VRT Inc.",
    address: "10F Marunouchi Building, 1-1-1 Marunouchi, Chiyoda, Tokyo",
  },
  contact: { email: "careers@vrt.example" },
  // Declared so the five-axis fold reads the undeclared candidate as
  // unrestricted (positive-compatible) — the decisions world's reading word must
  // not demote when the employment axis ships.
  employmentType: "FULL_TIME",
  jobLocation: "JP-13",
  baseSalary: { currency: "JPY", min: 8_000_000, max: 14_000_000, unit: "YEAR" },
  laborConditions: {
    placeOfWork: "Head office, 1-1-1 Marunouchi, Chiyoda, Tokyo",
    placeOfWorkChangeScope: "Any company office",
    workScopeChange: "Any duties assigned by the company",
    contractPeriod: { type: "indefinite" },
    probation: { exists: true, detail: "Three months on the same terms" },
    workingHours: { start: "09:00", end: "18:00", breakMinutes: 60, overtime: true },
    socialInsurance: ["health_insurance", "employees_pension"],
    smokingPolicy: { measures: "no_smoking_indoors" },
  },
});

const ASK_POSTING = JSON.stringify({
  schemaVersion: JOB_POSTING_VERSION,
  title: "Customer Success",
  description: "Help new customers get started.",
  hiringOrganization: { name: "VRT Inc." },
});

/**
 * Seed the whole VRT world into the (freshly prepared, truncated) e2e
 * database. The staff PERSON is created here with a fixed name; the staff
 * AUTH rows + session come from the real /org/signin walk in
 * global-setup.vrt.ts (signInStaff seeds auth for an existing person).
 */
export async function seedVrtWorld(): Promise<void> {
  const seeded = await withDb(async (client) => {
    const organizationId = (
      await client.query<{ id: string }>(
        // Explicit opt-out: VRT staff sessions are password-only with
        // no TOTP — keep the organization's staff-2FA enforcement off.
        "INSERT INTO organizations (id, name, require_staff_two_factor) " +
          "VALUES ($1, 'VRT Inc.', false) RETURNING id",
        [VRT_ORG_ID],
      )
    ).rows[0]?.id as string;

    // --- staff (viewer): person + membership ----------------------------------
    const staff = (
      await client.query<{ id: string; subject_token: string }>(
        `INSERT INTO persons (name, email, resume)
         VALUES ($1, $2, $3) RETURNING id, subject_token`,
        [VRT_STAFF_NAME, VRT_STAFF_EMAIL, RESUME(VRT_STAFF_NAME)],
      )
    ).rows[0] as { id: string; subject_token: string };
    await client.query(
      `INSERT INTO org_memberships (organization_id, person_id, role, onboarded_at) VALUES ($1, $2, 'member', now())`,
      [organizationId, staff.id],
    );
    // --- jobs: full room (job1) + ask-bearing minimal posting (job2) ----------
    await client.query(
      `INSERT INTO jobs (id, organization_id, title, posting, published_at)
       VALUES ($1, $2, 'Product Engineer', $3, now() - interval '10 days'),
              ($4, $2, 'Customer Success', $5, now() - interval '3 days')`,
      [VRT_JOB_FULL_ROOM_ID, organizationId, FULL_POSTING, VRT_JOB_ASK_ID, ASK_POSTING],
    );
    await client.query(
      `INSERT INTO job_versions (organization_id, job_id, version, posting)
       VALUES ($1, $2, 1, $3), ($1, $4, 1, $5)`,
      [organizationId, VRT_JOB_FULL_ROOM_ID, FULL_POSTING, VRT_JOB_ASK_ID, ASK_POSTING],
    );

    // Seed job1's tell state in both the room rail and brief with fixed strings.
    await client.query(
      `INSERT INTO job_briefs (organization_id, job_id, meet_criteria, decline_criteria, salary_latitude, talking_points)
       VALUES ($1, $2, 'Meet people who can explain their design choices.', 'Pass on applicants with less than three years of implementation experience.',
               'Offer up to JPY 16 million for someone ready to start immediately.', 'Highlight our AI-native development culture.')`,
      [organizationId, VRT_JOB_FULL_ROOM_ID],
    );

    // Use one enabled automatic rule and one excluded condition. The brief and comparison
    // must read the same rows.
    await client.query(
      `INSERT INTO job_conditions
         (id, organization_id, job_id, text, position, classification, enabled, rule)
       VALUES ('00000000-0000-4000-9000-000000000911', $1, $2, 'Requires some time in the office', 0, 'auto',
               true,
               '{"when":[{"field":"remote","anyOf":["full"]}]}'::jsonb),
              ('00000000-0000-4000-9000-000000000912', $1, $2, 'At least three years of professional Go experience', 1,
               'unsupported', true, NULL)`,
      [organizationId, VRT_JOB_FULL_ROOM_ID],
    );

    // Org-wide brief defaults v1, fixed rows + fixed row ids. job1's
    // brief keeps its default pin 0 (< v1), so the workspace recheck panel,
    // the room's quiet line, and the /company entry-card count all render in
    // the baselines deterministically.
    const orgDefaultsDoc = JSON.stringify({
      rows: [
        {
          id: "00000000-0000-4000-9000-000000000901",
          category: "meet",
          text: "Meet people who work independently.",
        },
        {
          id: "00000000-0000-4000-9000-000000000902",
          category: "avoid",
          text: "Avoid comparisons that disparage other companies.",
        },
      ],
    });
    await client.query(
      `INSERT INTO organization_brief_defaults (organization_id, doc, version)
       VALUES ($1, $2::jsonb, 1)`,
      [organizationId, orgDefaultsDoc],
    );
    await client.query(
      `INSERT INTO organization_brief_default_versions (organization_id, version, doc)
       VALUES ($1, 1, $2::jsonb)`,
      [organizationId, orgDefaultsDoc],
    );

    // Publication IS the delegation: job1's published_at above is
    // the whole full-room state.

    // job1's current pipeline state: one candidate is interviewing, with a pipeline row.
    const hana = (
      await client.query<{ id: string; subject_token: string }>(
        `INSERT INTO persons (id, name, email, resume)
         VALUES ($2, 'Hanako Kato', 'vrt-candidate-1@example.com', $1) RETURNING id, subject_token`,
        [RESUME("Hanako Kato"), VRT_MATCH_CANDIDATE_HANA_ID],
      )
    ).rows[0] as { id: string; subject_token: string };
    const requisitionId = (
      await client.query<{ id: string }>(
        `INSERT INTO requisitions (organization_id, job_id) VALUES ($1, $2) RETURNING id`,
        [organizationId, VRT_JOB_FULL_ROOM_ID],
      )
    ).rows[0]?.id as string;
    await client.query(
      `INSERT INTO candidacies
         (id, organization_id, requisition_id, person_id, state, applied_at, state_changed_at)
       VALUES ($1, $2, $3, $4, 'interviewing',
               now() - interval '8 days', now() - interval '2 days')`,
      [VRT_INTERVIEW_CANDIDACY_ID, organizationId, requisitionId, hana.id],
    );

    // The advance decision seat: an applied candidacy routed to the
    // staff viewer as the job owner, with an openToWork candidate whose
    // desired axes read against job1's posting — home / /org/decisions /
    // the job room render the advance card WITH its verdict line, and
    // /org/decisions/advance/<id> is its own VRT page. The desired salary sits
    // INSIDE job1's band but OUTSIDE every other seeded posting's, so no
    // other world's fit count moves. Relative backdates only (the waiting
    // chip is day-granular and stable under the anchored seed).
    const rikka = (
      await client.query<{ id: string; subject_token: string }>(
        `INSERT INTO persons (name, email, resume)
         VALUES ('Rikka Kato', 'vrt-candidate-4@example.com', $1) RETURNING id, subject_token`,
        [
          JSON.stringify({
            schemaVersion: CANDIDATE_PROFILE_VERSION,
            basics: { name: "Rikka Kato" },
            openToWork: true,
            mobility: "actively_looking",
            desiredLocations: ["JP-13"],
            desiredSalaries: [{ currency: "JPY", min: 9_000_000, max: 13_000_000, unit: "YEAR" }],
          }),
        ],
      )
    ).rows[0] as { id: string; subject_token: string };
    await client.query(
      `INSERT INTO candidacies
         (id, organization_id, requisition_id, person_id, state, applied_at, state_changed_at)
       VALUES ($1, $2, $3, $4, 'applied',
               now() - interval '5 days', now() - interval '5 days')`,
      [VRT_ADVANCE_CANDIDACY_ID, organizationId, requisitionId, rikka.id],
    );
    // Rikka's interest lets the owner open her profile from the advance card.
    // An employer proposal would also change the report's first contact.
    await client.query(
      `INSERT INTO interests
         (organization_id, provenance, occurred_at, actor_token, direction, person_token, job_id, kind)
       VALUES ($1, 'provided', now() - interval '6 days', $2, 'person_to_job', $2, $3, 'interested')`,
      [organizationId, rikka.subject_token, VRT_JOB_FULL_ROOM_ID],
    );
    // Advance decisions route to the job's assigned owners (nothing supplies
    // without one); the staff viewer takes job1's owner seat.
    await client.query(
      `INSERT INTO job_staff_assignments (organization_id, job_id, person_id, role)
       VALUES ($1, $2, $3, 'owner')`,
      [organizationId, VRT_JOB_FULL_ROOM_ID, staff.id],
    );

    // The matched candidate seat: one standing match card on job1,
    // drawn a day ago (the standing window is seven days), whose person's
    // desires read against job1's posting for the card's fit chips — the
    // home's “Matched candidates” section, the /org/decisions tab and the job room's
    // band render it, and the shell badge counts it. The draw instant is
    // relative (masked in the shots by the clock registry's row); no consent
    // grant, so the card wears the pseudonymous handle. The desired salary
    // sits inside job1's band only.
    const mao = (
      await client.query<{ id: string; subject_token: string }>(
        `INSERT INTO persons (id, name, email, resume)
         VALUES ($2, 'Mao Kato', 'vrt-candidate-7@example.com', $1) RETURNING id, subject_token`,
        [
          JSON.stringify({
            schemaVersion: CANDIDATE_PROFILE_VERSION,
            basics: { name: "Mao Kato" },
            work: [{ name: "Prior Inc.", position: "Engineer" }],
            openToWork: true,
            mobility: "actively_looking",
            desiredLocations: ["JP-13"],
            desiredSalaries: [{ currency: "JPY", min: 9_000_000, max: 13_000_000, unit: "YEAR" }],
          }),
          VRT_MATCHED_CANDIDATE_ID,
        ],
      )
    ).rows[0] as { id: string; subject_token: string };
    await client.query(
      `INSERT INTO match_cards (id, person_id, job_id, organization_id, drawn_at, round, position)
       VALUES ($1, $2, $3, $4, now() - interval '1 day', 1, 0)`,
      [VRT_MATCH_CARD_ID, mao.id, VRT_JOB_FULL_ROOM_ID, organizationId],
    );
    // The matches that /report counts. The trend prints one line per week from the first match, so the
    // instants are chosen for the week and not taken from the card above: seven days ago is last week and
    // the seed instant is this week on every weekday, and the picture always holds two lines.
    await client.query(
      `INSERT INTO impressions
         (organization_id, provenance, occurred_at, viewer_token, item_kind, item_ref, surface, rank, set_hash, ranker_version)
       VALUES ($1, 'observed', now() - interval '7 days', $2, 'job', $4, $5, 0, 'vrt-match-hana', 'seed'),
              ($1, 'observed', now(), $3, 'job', $4, $5, 0, 'vrt-match-mao', 'seed')`,
      [
        organizationId,
        hana.subject_token,
        mao.subject_token,
        VRT_JOB_FULL_ROOM_ID,
        MATCH_ROUND_SURFACE,
      ],
    );

    // Seed two relatively backdated outreach capture rows inside /report's one-month window.
    const jiro = (
      await client.query<{ id: string; subject_token: string }>(
        `INSERT INTO persons (id, name, email, resume)
         VALUES ($2, 'Jiro Kato', 'vrt-candidate-2@example.com', $1) RETURNING id, subject_token`,
        [RESUME("Jiro Kato"), VRT_EVAL_CANDIDATE_ID],
      )
    ).rows[0] as { id: string; subject_token: string };

    await client.query(
      `INSERT INTO interests
         (organization_id, provenance, occurred_at, actor_token, direction, person_token, job_id, kind)
       VALUES ($1, 'provided', now() - interval '3 days', $2, 'job_to_person', $3, $4, 'interested'),
              ($1, 'provided', now() - interval '5 days', $2, 'job_to_person', $5, $6, 'interested')`,
      [
        organizationId,
        staff.subject_token,
        hana.subject_token,
        VRT_JOB_FULL_ROOM_ID,
        jiro.subject_token,
        VRT_JOB_ASK_ID,
      ],
    );

    // job1's mutual band: a threadless, candidacy-less mutual pair.
    // FIXED instants (the inbox/thread posture — the band prints the absolute
    // mutual date), anchored before any rolling report window so the pair
    // never drifts into window-bound counts as the calendar advances.
    //
    // One window it does sit in: the anonymized market's `[now−15mo, now−3mo)`.
    // This organization's fixed-instant job→person rows (the 2026-01-14 send
    // on job3 below and the 2026-06-02 send here) are its in-window scout
    // sends for the EE `/report` own-position block, whose reply arm prints
    // the own rate plus the delta against the market median while at least
    // one of them is inside the window. The last one leaves it on 2027-09-02;
    // that day the arm turns into the reply-empty sentence and
    // `page-report-ee-*` can go red. The fix then is to re-harvest those
    // baselines — never to make these instants relative, because the room
    // band prints the mutual date and would move every day.
    const yui = (
      await client.query<{ id: string; subject_token: string }>(
        `INSERT INTO persons (id, name, email, resume)
         VALUES ($2, 'Yui Kato', 'vrt-candidate-3@example.com', $1) RETURNING id, subject_token`,
        [RESUME("Yui Kato"), VRT_MUTUAL_CANDIDATE_YUI_ID],
      )
    ).rows[0] as { id: string; subject_token: string };
    await client.query(
      `INSERT INTO interests
         (organization_id, provenance, occurred_at, actor_token, direction, person_token, job_id, kind)
       VALUES ($1, 'provided', TIMESTAMPTZ '2026-06-01T09:00:00Z', $2, 'person_to_job', $2, $3, 'interested'),
              ($1, 'provided', TIMESTAMPTZ '2026-06-02T09:00:00Z', $4, 'job_to_person', $2, $3, 'interested')`,
      [organizationId, yui.subject_token, VRT_JOB_FULL_ROOM_ID, staff.subject_token],
    );

    // job1's “People for this job” second arm (D-066): a person who said
    // interested to job1 from search and was never shown by the engine — the
    // overview list's “Interest from search” row with “No proposal”. FIXED instant
    // (the chip prints the absolute date); no exposure row, so the origin is
    // the interested's own instant and never the shot clock. One more person
    // is one more candidate inside the market fit (ASK_POSTING declares no
    // axis that could exclude her), so /report's and the room rail's
    // snapshot counts move by one — deterministic, the seed is fresh per run.
    const sora = (
      await client.query<{ id: string; subject_token: string }>(
        `INSERT INTO persons (id, name, email, resume)
         VALUES ($2, 'Sora Kato', 'vrt-candidate-6@example.com', $1) RETURNING id, subject_token`,
        [RESUME("Sora Kato"), VRT_SEARCH_CANDIDATE_SORA_ID],
      )
    ).rows[0] as { id: string; subject_token: string };
    await client.query(
      `INSERT INTO interests
         (organization_id, provenance, occurred_at, actor_token, direction, person_token, job_id, kind)
       VALUES ($1, 'provided', TIMESTAMPTZ '2026-06-03T09:00:00Z', $2, 'person_to_job', $2, $3, 'interested')`,
      [organizationId, sora.subject_token, VRT_JOB_FULL_ROOM_ID],
    );

    // The org admin seat: global setup signs this person in for the org chapter.
    const requester = (
      await client.query<{ id: string; subject_token: string }>(
        `INSERT INTO persons (name, email, resume)
         VALUES ('Saburo Sato', 'vrt-requester@example.com', $1) RETURNING id, subject_token`,
        [RESUME("Saburo Sato")],
      )
    ).rows[0] as { id: string; subject_token: string };
    // Keep the main staff member's role unchanged for other snapshots. Reuse an existing
    // person for admin-only pages so reports and counts keep their expected population.
    await client.query(
      `INSERT INTO org_memberships (organization_id, person_id, role, onboarded_at) VALUES ($1, $2, 'admin', now())`,
      [organizationId, requester.id],
    );
    // Keep two pending invitations for the list and its tab count. Only the second must
    // match the acceptance link's token.
    await client.query(
      `INSERT INTO org_staff_invitations (organization_id, email, role, token_hash, invited_by_person_id, expires_at, created_at)
       VALUES ($1, 'vrt-invitee-0@example.com', 'member', 'vrt-invite-hash-0', $2, now() - interval '1 day', now() - interval '8 days'),
              ($1, 'vrt-invitee-1@example.com', 'member', 'vrt-invite-hash-1', $2, now() + interval '7 days', now() - interval '1 second'),
              ($1, 'vrt-invitee-2@example.com', 'evaluator', $3, $2, now() + interval '7 days', now())`,
      [organizationId, requester.id, createHash("sha256").update(VRT_INVITE_TOKEN).digest("hex")],
    );
    // /company: intro+facts+links in the canonical profile using choke-point vocabulary.
    await client.query(
      `INSERT INTO organization_profiles (organization_id, profile) VALUES ($1, $2)`,
      [
        organizationId,
        JSON.stringify({
          schemaVersion: COMPANY_PROFILE_VERSION,
          intro:
            "## About us\n\nWe use our own AI hiring tools. Candidates and hiring teams each have an agent to discuss roles and schedule interviews.",
          facts: [
            { label: "Founded", value: "2024" },
            { label: "Employees", value: "120" },
            { label: "Location", value: "Tokyo and remote" },
          ],
          links: [{ label: "Company website", url: "https://example.com/vrt" }],
        }),
      ],
    );

    // The community job settings omit the Webhook panel, so the seed
    // needs no job webhook endpoint.

    // ============== home / inbox / thread / availability / evaluate ==============
    // The completed evaluation request stays out of the staff queue.
    // Other fixtures add open decisions for staff, including a reply
    // and a schedule decision for job2. The home board shows job1 under
    // attention and the draft under preparation. staff-home.spec.ts
    // checks the reasons shown on the board.

    // home: a draft job posting belongs to the preparing group until it is published.
    const DRAFT_POSTING = JSON.stringify({
      schemaVersion: JOB_POSTING_VERSION,
      title: "Accountant",
      description: "Handle monthly closing and payments.",
      hiringOrganization: { name: "VRT Inc." },
    });
    await client.query(
      `INSERT INTO jobs (id, organization_id, title, posting, published_at)
       VALUES ($1, $2, 'Accountant', $3, NULL)`,
      [VRT_JOB_DRAFT_ID, organizationId, DRAFT_POSTING],
    );
    await client.query(
      `INSERT INTO job_versions (organization_id, job_id, version, posting) VALUES ($1, $2, 1, $3)`,
      [organizationId, VRT_JOB_DRAFT_ID, DRAFT_POSTING],
    );

    // inbox+thread: seed a Hanako × job2 thread with three messages: candidate human → staff agent → staff
    // human. The latest message stays on the staff side so no reply decision is offered. Use fixed absolute
    // timestamps: bubble metadata and list latestMessageAt render inline, and date glyph widths were observed
    // to move the mask and following text by several pixels. Neither surface has a relative label, so fixed
    // timestamps are the only deterministic seed. Keep them older than /report's rolling one-month window so
    // they never enter the reply funnel or event timeline.
    // The chat's own birth is FIXED too (the candidate room's posture): the
    // proposal seeded below must be written after it on the database clock,
    // and nothing on the employer side prints the birth.
    await client.query(
      `INSERT INTO threads (id, organization_id, subject_kind, subject_ref, created_at)
       VALUES ($1, $2, 'job', $3, '2026-01-13T09:00:00+09:00')`,
      [VRT_THREAD_ID, organizationId, VRT_JOB_ASK_ID],
    );
    // The chat's first topic opens at its birth (one chat per pair, jobs as topics).
    await client.query(
      `INSERT INTO thread_topics (organization_id, thread_id, kind, ref, opened_at)
       SELECT organization_id, id, 'job', subject_ref, created_at FROM threads WHERE id = $1`,
      [VRT_THREAD_ID],
    );
    await client.query(
      `INSERT INTO thread_participants (organization_id, thread_id, person_id, role)
       VALUES ($1, $2, $3, 'candidate'), ($1, $2, $4, 'employer')`,
      [organizationId, VRT_THREAD_ID, hana.id, staff.id],
    );

    // reply decision: a Saburo × job2 thread whose latest message is the candidate's, so the
    // staff queue, home and /org/decisions/reply/<id> render the inline reply card. A FRESH person: a thread on an
    // existing pair would move that pair's first move out of /report's rolling window and shrink its funnel.
    // Fixed instants for the same reason as above, older than the window; the card's relative wait line is
    // masked per slug.
    const saburo = (
      await client.query<{ id: string }>(
        `INSERT INTO persons (name, email, resume)
         VALUES ('Saburo Kato', 'vrt-candidate-5@example.com', $1) RETURNING id`,
        [RESUME("Saburo Kato")],
      )
    ).rows[0] as { id: string };
    await client.query(
      `INSERT INTO threads (id, organization_id, subject_kind, subject_ref) VALUES ($1, $2, 'job', $3)`,
      [VRT_REPLY_THREAD_ID, organizationId, VRT_JOB_ASK_ID],
    );
    // The chat's first topic opens at its birth (one chat per pair, jobs as topics).
    await client.query(
      `INSERT INTO thread_topics (organization_id, thread_id, kind, ref, opened_at)
       SELECT organization_id, id, 'job', subject_ref, created_at FROM threads WHERE id = $1`,
      [VRT_REPLY_THREAD_ID],
    );
    await client.query(
      `INSERT INTO thread_participants (organization_id, thread_id, person_id, role)
       VALUES ($1, $2, $3, 'candidate'), ($1, $2, $4, 'employer')`,
      [organizationId, VRT_REPLY_THREAD_ID, saburo.id, staff.id],
    );

    // The schedule decision seat: Saburo's screening_passed
    // candidacy on job2 with ONE candidate-accepted proposed slot, routed to
    // the staff viewer as job2's owner.
    // The candidacy's own instants are FIXED and older than /report's window
    // (a relative applied_at would enter its funnel); only the slot is a
    // relative 10 days out, at a FIXED time of day (11:00 JST), so the 3-day
    // grid's frame never moves vertically while every day-bound text (slot
    // label, day heads, week range) is masked per slug.
    await client.query(
      `INSERT INTO job_staff_assignments (organization_id, job_id, person_id, role)
       VALUES ($1, $2, $3, 'owner')`,
      [organizationId, VRT_JOB_ASK_ID, staff.id],
    );
    const scheduleRequisitionId = (
      await client.query<{ id: string }>(
        `INSERT INTO requisitions (organization_id, job_id) VALUES ($1, $2) RETURNING id`,
        [organizationId, VRT_JOB_ASK_ID],
      )
    ).rows[0]?.id as string;
    await client.query(
      `INSERT INTO candidacies
         (id, organization_id, requisition_id, person_id, state, applied_at, state_changed_at)
       VALUES ($1, $2, $3, $4, 'screening_passed',
               '2026-01-10T09:00:00+09:00', '2026-01-12T09:00:00+09:00')`,
      [VRT_SCHEDULE_CANDIDACY_ID, organizationId, scheduleRequisitionId, saburo.id],
    );
    await client.query(
      `INSERT INTO interview_slots
         (organization_id, candidacy_id, starts_at, ends_at, status, candidate_response, responded_at)
       VALUES ($1, $2,
               date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC' + interval '10 days 2 hours',
               date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC' + interval '10 days 3 hours',
               'proposed', 'accepted', now() - interval '1 day')`,
      [organizationId, VRT_SCHEDULE_CANDIDACY_ID],
    );
    // Three messages so the reply card's chat window (`decisions-chat`) shoots full; the
    // oldest is the candidate's opener, and no surface draws the count or anything but the latest.
    await client.query(
      `INSERT INTO messages (organization_id, thread_id, sender_person_id, origin, body, created_at)
       VALUES ($1, $2, $3, 'human', 'Hello, I saw the job listing and wanted to reach out.', '2026-01-15T09:30:00+09:00'),
              ($1, $2, $4, 'human', 'I read your resume and would love to talk.', '2026-01-15T10:00:00+09:00'),
              ($1, $2, $3, 'human', 'Thanks. When are you free next week?', '2026-01-15T11:00:00+09:00')`,
      [organizationId, VRT_REPLY_THREAD_ID, saburo.id, staff.id],
    );
    await client.query(
      `INSERT INTO messages (organization_id, thread_id, sender_person_id, origin, body, created_at)
       VALUES ($1, $2, $3, 'human', 'Could you suggest some dates for an informal chat?', '2026-01-13T10:00:00+09:00'),
              ($1, $2, $4, 'agent', 'I am comparing available times. Please bear with me.', '2026-01-14T09:30:00+09:00'),
              ($1, $2, $4, 'human', 'How about next Tuesday or Wednesday afternoon?', '2026-01-14T10:00:00+09:00')`,
      [organizationId, VRT_THREAD_ID, hana.id, staff.id],
    );
    // A proposal AFTER the chat opened: the staff viewer proposed
    // job3 to Hanako from the chat — the thread page's record ends with the
    // one “{actor} proposed {title}” row. FIXED instants on both clocks
    // (the boundary reads the row's created_at against the thread's, so the
    // write clock is pinned too). job3, NOT job1: /report's funnel is an
    // entry cohort keyed on the pair's FIRST reach, so a fixed-instant row on
    // Hanako × job1 would move that pair's first move (the relative outreach
    // capture above) out of the rolling window and shrink the funnel; job3 is
    // unpublished today, so it sits in no report and the proposal seat drops
    // it (the record keeps the row — the one “open: false” posture).
    await client.query(
      `INSERT INTO interests
         (organization_id, provenance, occurred_at, created_at, actor_token, direction, person_token, job_id, kind)
       VALUES ($1, 'provided', '2026-01-14T11:00:00+09:00', '2026-01-14T11:00:00+09:00', $2, 'job_to_person', $3, $4, 'offered')`,
      [organizationId, staff.subject_token, hana.subject_token, VRT_JOB_DRAFT_ID],
    );
    // The candidate's open request for another job (D-065): Hanako
    // asked from the chat AFTER that proposal (a request a proposal already
    // answered would read closed), so the thread page carries the one
    // current-state sentence, the solid “Propose” and the request's row,
    // and the inbox row its “You have been asked for a proposal”. FIXED instant.
    await client.query(
      `INSERT INTO proposal_requests (organization_id, person_id, thread_id, requested_at, created_at)
       VALUES ($1, $2, $3, '2026-01-14T11:30:00+09:00', '2026-01-14T11:30:00+09:00')`,
      [organizationId, hana.id, VRT_THREAD_ID],
    );

    // The agreed-terms chat (ADR-0229): Jiro × job2, whose topic moved
    // from the job to the agreement he answered “Proceed with this agreement” on — the
    // thread page's “Agreement record” seat reads the topic-now line and offers no
    // hand, the topic row says the agreed terms with the job under “History”,
    // and the record shows history's one sentence. An EXISTING person on
    // purpose (/report and the job brief count organization-wide persons —
    // a new one moves their baselines) who has no chat with the staff viewer
    // yet; FIXED instants older than /report's window (the seat's date and
    // the bubble metadata print absolute dates); the latest message on the
    // staff side so no reply decision enters the queue. His first word here
    // was written while the chat was on job2, so it is his reply on job2 —
    // the pair's first move, older than the window: /report's default window
    // does not count the pair among its entrants, job2's funnel reads zero
    // there, and the period's one case comes from job1. Nothing of the terms
    // is written. The inbox list gains this one row — its baseline moves with it.
    const agreedCandidate = { id: jiro.id };
    await client.query(
      `INSERT INTO threads (id, organization_id, subject_kind, subject_ref, created_at)
       VALUES ($1, $2, 'job', $3, '2026-01-16T09:00:00+09:00')`,
      [VRT_AGREED_THREAD_ID, organizationId, VRT_JOB_ASK_ID],
    );
    await client.query(
      `INSERT INTO thread_topics (organization_id, thread_id, kind, ref, opened_at)
       SELECT organization_id, id, 'job', subject_ref, created_at FROM threads WHERE id = $1`,
      [VRT_AGREED_THREAD_ID],
    );
    await client.query(
      `INSERT INTO thread_participants (organization_id, thread_id, person_id, role)
       VALUES ($1, $2, $3, 'candidate'), ($1, $2, $4, 'employer')`,
      [organizationId, VRT_AGREED_THREAD_ID, agreedCandidate.id, staff.id],
    );
    await client.query(
      `INSERT INTO messages (organization_id, thread_id, sender_person_id, origin, body, created_at)
       VALUES ($1, $2, $3, 'human', 'Could we discuss different terms for the role?', '2026-01-16T09:30:00+09:00'),
              ($1, $2, $4, 'human', 'Agreed. Let us proceed on those terms.', '2026-01-17T10:00:00+09:00')`,
      [organizationId, VRT_AGREED_THREAD_ID, agreedCandidate.id, staff.id],
    );
    const agreedRecord = (
      await client.query<{ id: string }>(
        `INSERT INTO agreements
           (organization_id, person_id, thread_id, origin, recorded_by_person_id, recorded_at, answer, answered_at)
         VALUES ($1, $2, $3, 'chat', $4, '2026-01-17T10:05:00+09:00', 'proceed', '2026-01-17T15:00:00+09:00')
         RETURNING id`,
        [organizationId, agreedCandidate.id, VRT_AGREED_THREAD_ID, staff.id],
      )
    ).rows[0] as { id: string };
    await client.query(
      `INSERT INTO thread_topics (organization_id, thread_id, kind, ref, opened_at)
       VALUES ($1, $2, 'agreement', $3, '2026-01-17T15:00:00+09:00')`,
      [organizationId, VRT_AGREED_THREAD_ID, agreedRecord.id],
    );
    await client.query(
      `UPDATE threads SET subject_kind = 'agreement', subject_ref = $2 WHERE id = $1`,
      [VRT_AGREED_THREAD_ID, agreedRecord.id],
    );
    // The seat the agreement opened (D-061): one proposed slot on a
    // requisition that names the agreement and no job, so the thread shot
    // draws the slot section's row and the propose hand. Fixed instants.
    const agreedSeat = (
      await client.query<{ id: string }>(
        `INSERT INTO requisitions (organization_id, agreement_id) VALUES ($1, $2) RETURNING id`,
        [organizationId, agreedRecord.id],
      )
    ).rows[0] as { id: string };
    const agreedCandidacy = (
      await client.query<{ id: string }>(
        `INSERT INTO candidacies
           (organization_id, requisition_id, person_id, state, applied_at, state_changed_at)
         VALUES ($1, $2, $3, 'applied', '2026-01-18T10:00:00+09:00', '2026-01-18T10:00:00+09:00')
         RETURNING id`,
        [organizationId, agreedSeat.id, agreedCandidate.id],
      )
    ).rows[0] as { id: string };
    await client.query(
      `INSERT INTO interview_slots (organization_id, candidacy_id, starts_at, ends_at, status, created_at)
       VALUES ($1, $2, '2026-02-05T14:00:00+09:00', '2026-02-05T15:00:00+09:00', 'proposed', '2026-01-18T10:00:00+09:00')`,
      [organizationId, agreedCandidacy.id],
    );
    // The completed interview on the agreed terms (D-069): ONE
    // confirmed slot whose FIXED window closed, neither verdict recorded — the
    // thread shot draws the stance line and the row's advance/pass hands. No
    // interviewer and no job, so the org calendar and the decisions queue do
    // not see it; the hands print no date.
    await client.query(
      `INSERT INTO interview_slots
         (organization_id, candidacy_id, starts_at, ends_at, status, candidate_response, responded_at, confirmed_at, created_at)
       VALUES ($1, $2, '2026-01-28T14:00:00+09:00', '2026-01-28T15:00:00+09:00', 'confirmed', 'accepted',
               '2026-01-19T09:00:00+09:00', '2026-01-19T10:00:00+09:00', '2026-01-18T11:00:00+09:00')`,
      [organizationId, agreedCandidacy.id],
    );

    // The workflow assigns the interview evaluation to VRT staff without a
    // requester. The staff member also sends a request to the admin.
    // That request stays open in the admin's queue. Reuse Jiro and Hanako because
    // adding a person changes /report and job-brief candidate counts. Fix request timestamps for the same
    // inline-rendering reason as the thread.
    // The job's evaluation form — both lanes, all three aspect types: the evaluate-detail shot
    // renders the INTERVIEW
    // lane's widgets (an interview-origin request, so the handoff block
    // shows), typed answers pre-filled from the item below; the DOC lane's
    // widgets render on the decisions-advance shot's judgment card, and its
    // definitions steer the home/decisions applied-leg card to the detail.
    await client.query(
      `INSERT INTO job_evaluation_forms (job_id, organization_id, aspects)
       VALUES ($1, $2, $3::jsonb)`,
      [
        VRT_JOB_FULL_ROOM_ID,
        organizationId,
        JSON.stringify({
          doc: [
            {
              type: "choice",
              label: "Resume impression",
              required: true,
              options: ["Strong yes", "Meet to confirm", "Pass"],
            },
            {
              type: "multi",
              label: "Interview topics",
              required: false,
              options: ["Design depth", "Hands-on work", "Terms"],
            },
            { type: "text", label: "Resume notes", required: false },
          ],
          interview: [
            {
              type: "choice",
              label: "Design rationale",
              required: true,
              options: ["Clear", "Needs support"],
            },
            {
              type: "multi",
              label: "Key strengths",
              required: false,
              options: ["Structured thinking", "Initiative", "Listening"],
            },
            { type: "text", label: "Interview notes", required: true },
          ],
        }),
      ],
    );
    // Jiro's doc-decided candidacy + the decision-record ledger row: the document screening
    // decision that filed the handoff the
    // interview-origin request below opens with. Fixed instants, before the
    // request's own, so the chronology (decide → interview ask) holds.
    await client.query(
      `INSERT INTO candidacies
         (id, organization_id, requisition_id, person_id, state, applied_at, state_changed_at)
       VALUES ($1, $2, $3, $4, 'screening_passed',
               '2026-01-05T09:00:00+09:00', '2026-01-10T10:00:00+09:00')`,
      [VRT_DOC_DECIDED_CANDIDACY_ID, organizationId, requisitionId, jiro.id],
    );
    await client.query(
      `INSERT INTO candidacy_decision_records
         (organization_id, candidacy_id, job_id, person_id, stage,
          aspect_answers, deciding_note, handoff_note, created_at)
       VALUES ($1, $2, $3, $4, 'doc', $5::jsonb, $6, $7,
               '2026-01-10T10:00:00+09:00')`,
      [
        organizationId,
        VRT_DOC_DECIDED_CANDIDACY_ID,
        VRT_JOB_FULL_ROOM_ID,
        jiro.id,
        JSON.stringify([
          { aspect: "Resume impression", type: "choice", answer: "Strong yes" },
          { aspect: "Interview topics", type: "multi", answer: ["Design depth", "Terms"] },
          {
            aspect: "Resume notes",
            type: "text",
            answer: "Explains the reasoning behind design decisions.",
          },
        ]),
        "Combines implementation with communication",
        "Ask for concrete examples of the reasoning behind design decisions",
      ],
    );
    // Interview-origin: the workflow files it for the interviewer — no
    // requester (nobody's name is invented).
    await client.query(
      `INSERT INTO evaluation_requests (id, organization_id, job_id, requester_person_id, evaluator_person_id, origin, created_at)
       VALUES ($1, $2, $3, NULL, $4, 'interview', '2026-01-15T09:00:00+09:00')`,
      [VRT_EVAL_REQUEST_ID, organizationId, VRT_JOB_FULL_ROOM_ID, staff.id],
    );
    await client.query(
      `INSERT INTO evaluation_request_items (organization_id, request_id, person_id, grade, aspect_answers, note, evaluated_at)
       VALUES ($1, $2, $3, 'A', $4::jsonb, 'Explains designs clearly.', '2026-01-16T10:00:00+09:00')`,
      [
        organizationId,
        VRT_EVAL_REQUEST_ID,
        jiro.id,
        JSON.stringify([
          { aspect: "Design rationale", type: "choice", answer: "Clear" },
          { aspect: "Key strengths", type: "multi", answer: ["Structured thinking", "Initiative"] },
          {
            aspect: "Interview notes",
            type: "text",
            answer: "Explains the reasoning behind design decisions.",
          },
        ]),
      ],
    );
    await client.query(
      `INSERT INTO candidate_evaluations (organization_id, person_id, grade, note)
       VALUES ($1, $2, 'A', 'Explains designs clearly.')`,
      [organizationId, jiro.id],
    );
    // --- post-interview decision screen: Hanako's interviewing candidacy gets a
    // COMPLETED, employer-unverdicted confirmed slot, so job1's owner (the
    // VRT staff) holds a post-interview advance decision: the home/queue
    // cards show the evaluation progress (1/3), and /org/decisions/advance/<id> is the
    // decisions-advance-interview page. Three assignments share the slot: Saburo
    // (submitted — the comparison rows), Shiro (unsubmitted — the pending fact
    // line, requested three days ago relative → stable), and the VRT staff (unsubmitted —
    // the link's own-turn door; this also puts one open evaluate card in the
    // staff queue, deliberately part of this world). The candidate's intent
    // chip prints an absolute date on the DETAIL, so its instant carries a
    // fixed month/day and takes its YEAR from the clock: the shot's same-year
    // test then holds in every calendar year without moving the printed 1/20.
    const shiro = (
      await client.query<{ id: string; subject_token: string }>(
        `INSERT INTO persons (name, email, resume)
         VALUES ($1, $2, $3) RETURNING id, subject_token`,
        [VRT_EVALUATOR_NAME, VRT_EVALUATOR_EMAIL, RESUME(VRT_EVALUATOR_NAME)],
      )
    ).rows[0] as { id: string; subject_token: string };
    // His `evaluator` membership is what lets the VRT lane sign him in for
    // the evaluator's `/org/decisions` shot (D-191). It moves two kinds of
    // baseline. The member list gains his row, and its tab heading counts
    // every membership whatever the role, so the `org-members` and
    // `org-members-invites` shots both move. The brief's matching-candidate
    // count leaves him out, because it skips an org member who is not open to
    // work, so the `brief-external-missing` shots move too.
    await client.query(
      `INSERT INTO org_memberships (organization_id, person_id, role, onboarded_at) VALUES ($1, $2, 'evaluator', now())`,
      [organizationId, shiro.id],
    );
    const interviewSlotId = (
      await client.query<{ id: string }>(
        `INSERT INTO interview_slots
           (organization_id, candidacy_id, starts_at, status, candidate_response, responded_at,
            candidate_verdict, candidate_verdict_at)
         VALUES ($1, $2, '2026-01-21T15:00:00+09:00', 'confirmed', 'accepted', '2026-01-19T10:00:00+09:00',
                 'continue', $3::timestamptz) RETURNING id`,
        [organizationId, VRT_INTERVIEW_CANDIDACY_ID, vrtClockYearInstant("01-20T10:00:00+09:00")],
      )
    ).rows[0]?.id as string;
    // Keep the slot and staff assignment fixed. The waiting label is masked but the
    // evaluation list prints the assignment time to the minute. Derive Shiro's assignment
    // and reminder from the run time because the decision panel displays elapsed days.
    const interviewEvaluators: Array<[string, boolean, string, string]> = [
      [requester.id, true, "'2026-01-22T09:00:00+09:00'", "NULL, 0"],
      [shiro.id, false, "now() - interval '3 days'", "now() - interval '36 hours', 1"],
      [staff.id, false, "'2026-01-22T09:00:00+09:00'", "NULL, 0"],
    ];
    for (const [evaluatorId, submitted, filedAt, reminded] of interviewEvaluators) {
      const filed = (
        await client.query<{ id: string }>(
          `INSERT INTO evaluation_requests
             (organization_id, job_id, requester_person_id, evaluator_person_id, origin, interview_slot_id, created_at,
              last_reminded_at, reminder_count)
           VALUES ($1, $2, NULL, $3, 'interview', $4, ${filedAt}, ${reminded}) RETURNING id`,
          [organizationId, VRT_JOB_FULL_ROOM_ID, evaluatorId, interviewSlotId],
        )
      ).rows[0]?.id as string;
      await client.query(
        `INSERT INTO evaluation_request_items (organization_id, request_id, person_id, grade, aspect_answers, note, evaluated_at)
         VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7)`,
        submitted
          ? [
              organizationId,
              filed,
              hana.id,
              "A",
              JSON.stringify([
                { aspect: "Design rationale", type: "choice", answer: "Clear" },
                {
                  aspect: "Key strengths",
                  type: "multi",
                  answer: ["Structured thinking", "Listening"],
                },
                {
                  aspect: "Interview notes",
                  type: "text",
                  answer: "Explains implementation decisions in their own words.",
                },
              ]),
              "Explains designs clearly. Try a practical example next.",
              "2026-01-21T10:00:00+09:00",
            ]
          : [organizationId, filed, hana.id, null, "[]", "", null],
      );
    }

    const sentRequestId = (
      await client.query<{ id: string }>(
        `INSERT INTO evaluation_requests (organization_id, job_id, requester_person_id, evaluator_person_id, created_at)
         VALUES ($1, $2, $3, $4, '2026-01-14T15:00:00+09:00') RETURNING id`,
        [organizationId, VRT_JOB_ASK_ID, staff.id, requester.id],
      )
    ).rows[0]?.id as string;
    await client.query(
      `INSERT INTO evaluation_request_items (organization_id, request_id, person_id) VALUES ($1, $2, $3)`,
      [organizationId, sentRequestId, hana.id],
    );

    // availability: seed two manually created slots at future relative dates.
    // +9d/+10d always falls outside the week grid's visible first week (now ≥
    // Monday, so now+9d ≥ Monday+9d > Monday+7d), so the /org/calendar shot
    // renders a deterministic empty grid — a day-relative slot would land on a
    // run-day-dependent column otherwise.
    //
    // Two short slots on the schedule seat's agreed day, at 06:00 and 07:00
    // JST: a half hour, which holds one line of its times where they fold to
    // two, and a quarter hour, which holds none. The decision calendar's
    // panel opens with 09:00 at its top edge, so its shots do not hold them,
    // and no candidate's availability or proposed interview is that early —
    // no overlap and no fit annotation reads them.
    await client.query(
      `INSERT INTO availability_slots (person_id, starts_at, ends_at, source, created_at)
       VALUES ($1, date_trunc('day', now()) + interval '9 days 3 hours', date_trunc('day', now()) + interval '9 days 4 hours', 'manual', now() - interval '3 days'),
              ($1, date_trunc('day', now()) + interval '10 days 3 hours', date_trunc('day', now()) + interval '10 days 5 hours', 'manual', now() - interval '2 days'),
              ($1, date_trunc('day', now()) + interval '9 days 21 hours', date_trunc('day', now()) + interval '9 days 21 hours 30 minutes', 'manual', now() - interval '2 days'),
              ($1, date_trunc('day', now()) + interval '9 days 22 hours', date_trunc('day', now()) + interval '9 days 22 hours 15 minutes', 'manual', now() - interval '2 days')`,
      [staff.id],
    );

    // The staff consent page reads the client name from this row and the
    // grant from the signed VRT_ORG_CONSENT_QUERY. Seeding the client alone
    // lets the page show the grant and return host without adding a connection
    // to the member's AI tab. The admin's connection is seeded after sign-in.
    await client.query(
      `INSERT INTO staff_auth_oauth_clients (name, client_id, redirect_uris, disabled)
       VALUES ('Claude', $1, ARRAY[$2::text], false)`,
      [VRT_ORG_CONSENT_CLIENT_ID, VRT_ORG_CONSENT_REDIRECT_URI],
    );
    return { organizationId, staffId: staff.id };
  });

  // Assign the staff member through the Drizzle writer so the default inbox tab shows
  // this thread. Assignment alone creates no reply decision. The candidate must have
  // sent the latest message.
  await seedThreadWorkstate({
    organizationId: seeded.organizationId,
    threadId: VRT_THREAD_ID,
    assigneePersonId: seeded.staffId,
    status: "open",
  });
  // The reply thread is assigned too: the assignee is the reply arm's first-priority addressee, and
  // the inbox's default tab lists it deterministically (fixed instants).
  await seedThreadWorkstate({
    organizationId: seeded.organizationId,
    threadId: VRT_REPLY_THREAD_ID,
    assigneePersonId: seeded.staffId,
    status: "open",
  });
  await seedApplicationConsentParity();
}

/**
 * ADR-0200 / migration-0159 parity: every raw-seeded candidacy owes its
 * application-derived grant — applying is what creates a candidacy in the
 * shipped system, and applying writes the `granted`/`full` consent event.
 * Without this pass the world is one the shipped system cannot produce, and
 * every candidacy surface would render the pseudonymous handle. Idempotent
 * under the NOT EXISTS guard; deliberately covers terminal candidacies too
 * (their application granted, and nothing here withdrew).
 */
async function seedApplicationConsentParity(): Promise<void> {
  await withDb((client) =>
    client.query(
      `INSERT INTO consent_records
         (provenance, occurred_at, person_token, grantee_organization_id, kind, level)
       SELECT 'provided', c.applied_at, p.subject_token, c.organization_id, 'granted', 'full'
       FROM candidacies c
       JOIN persons p ON p.id = c.person_id
       WHERE NOT EXISTS (
         SELECT 1 FROM consent_records r
         WHERE r.person_token = p.subject_token
           AND r.grantee_organization_id = c.organization_id
           AND r.kind = 'granted' AND r.level = 'full'
       )`,
    ),
  );
}

// Isolate candidate fixtures in a second organization so they cannot change the staff
// snapshots.

export const VRT_CANDIDATE_EMAIL = "vrt-hana@example.com";
const VRT_CANDIDATE_NAME = "Hanako Test";
export const VRT_ONBOARDING_EMAIL = "vrt-ready@example.com";
const VRT_ONBOARDING_NAME = "Susumu Mori";
/**
 * Give this candidate work history and a desired location before onboarding. The separate
 * empty profile still needs to show the skip actions.
 */
export const VRT_ONBOARDING_MATERIAL_EMAIL = "vrt-onboarding-material@example.com";
const VRT_ONBOARDING_MATERIAL_NAME = "Soroi Mori";
export const VRT_MATERIAL_CANDIDATE_EMAIL = "vrt-material@example.com";
const VRT_MATERIAL_CANDIDATE_NAME = "Mio Aoki";
/** The phone-row state personas — one fixed account state each. */
export const VRT_PHONE_FULL_EMAIL = "vrt-phone-full@example.com";
const VRT_PHONE_FULL_NAME = "Kei Abe";
export const VRT_PHONE_AUTH_EMAIL = "vrt-phone-auth@example.com";
const VRT_PHONE_AUTH_NAME = "Mamoru Abe";
export const VRT_PHONE_CODE_EMAIL = "vrt-phone-code@example.com";
const VRT_PHONE_CODE_NAME = "Toru Abe";
/** The SMS-2FA state personas — one fixed account state each. */
export const VRT_2FA_ON_EMAIL = "vrt-2fa-on@example.com";
const VRT_2FA_ON_NAME = "Yu Ono";
export const VRT_2FA_CODE_EMAIL = "vrt-2fa-code@example.com";
const VRT_2FA_CODE_NAME = "Toru Ono";
export const VRT_2FA_SETUP_EMAIL = "vrt-2fa-setup@example.com";
const VRT_2FA_SETUP_NAME = "Iri Ono";
const VRT_2FA_DONE_NAME = "Kan Ono";
/**
 * The completion view drive mutates and session-rotates its account, so each VRT
 * project gets its OWN persona (one shared persona let the first project's
 * activation rotate away the session the others rode — the parallel
 * twin of AGENTS.md's shared-namespace test ban). The shot's prepare signs
 * in fresh per project; no captured storage state exists for these.
 */
export const VRT_2FA_DONE_EMAILS = {
  "desktop-light": "vrt-2fa-done-desktop-light@example.com",
  "desktop-dark": "vrt-2fa-done-desktop-dark@example.com",
  "mobile-light": "vrt-2fa-done-mobile-light@example.com",
  "mobile-dark": "vrt-2fa-done-mobile-dark@example.com",
} as const;

/** Fixed candidate-page ids — URLs are part of the shot identity. */
export const VRT_CAND_JOB_ENGAGEMENT_ID = "00000000-0000-4000-8000-000000000401";
const VRT_CAND_JOB_CONVERSATION_ID = "00000000-0000-4000-8000-000000000402";
const VRT_CAND_JOB_MUTUAL_ID = "00000000-0000-4000-8000-000000000403";
export const VRT_CAND_JOB_APPLY_ID = "00000000-0000-4000-8000-000000000404";
/** The /decisions/slot/:ref decision unit (= the candidacy id, pinned). */
export const VRT_CAND_CANDIDACY_ID = "00000000-0000-4000-8000-000000000501";

/**
 * MCP consent-screen fixtures: the signed authorize query
 * `/oauth/consent` renders from (URL identity, signed under the lane's
 * candidate secret the way the authorize endpoint signs it), plus
 * the fixed client the grant names. The name "Claude" matches the mock's
 * canonical client; the redirect URI is what the host beside the title is
 * read from. The expiry derives from the run clock (ADR-0140) — the page
 * needs only "in the future", and the surface never renders it.
 */
const VRT_CONSENT_CLIENT_ID = "vrt-consent-client";
const VRT_CONSENT_REDIRECT_URI = "https://claude.ai/api/mcp/auth_callback";
export const VRT_CONSENT_QUERY = signedConsentQuery("candidate", {
  clientId: VRT_CONSENT_CLIENT_ID,
  redirectUri: VRT_CONSENT_REDIRECT_URI,
  scopes: [...CORE_CANDIDATE_OAUTH_SCOPES, "offline_access"],
});

/** The captured candidate sessions (global-setup.vrt.ts writes them). */
export const VRT_CANDIDATE_STORAGE_STATE = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  ".auth",
  "vrt-candidate.json",
);
export const VRT_ONBOARDING_STORAGE_STATE = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  ".auth",
  "vrt-onboarding.json",
);
export const VRT_ONBOARDING_MATERIAL_STORAGE_STATE = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  ".auth",
  "vrt-onboarding-material.json",
);
export const VRT_MATERIAL_CANDIDATE_STORAGE_STATE = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  ".auth",
  "vrt-material.json",
);
export const VRT_PHONE_FULL_STORAGE_STATE = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  ".auth",
  "vrt-phone-full.json",
);
export const VRT_PHONE_AUTH_STORAGE_STATE = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  ".auth",
  "vrt-phone-auth.json",
);
export const VRT_PHONE_CODE_STORAGE_STATE = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  ".auth",
  "vrt-phone-code.json",
);
export const VRT_2FA_ON_STORAGE_STATE = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  ".auth",
  "vrt-2fa-on.json",
);
export const VRT_2FA_CODE_STORAGE_STATE = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  ".auth",
  "vrt-2fa-code.json",
);
export const VRT_2FA_SETUP_STORAGE_STATE = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  ".auth",
  "vrt-2fa-setup.json",
);
const VRT_MATERIAL_REF = "inline:vrt-resume-material";
const VRT_MATERIAL_LABEL = "resume.json";
// clock-free: fixed import display identity for the dedicated VRT material card.
const VRT_MATERIAL_CREATED_AT = new Date("2026-01-10T03:00:00.000Z");
const VRT_MATERIAL_FRAGMENT = importFragmentWriteSchema.parse({
  work: [
    { name: "VRT One", position: "Product Engineer", provenance: "provided" },
    { name: "VRT Two", position: "Software Engineer", provenance: "provided" },
  ],
  education: [
    { institution: "VRT Technical University", area: "Computer Science", provenance: "provided" },
  ],
  skills: ["TypeScript", "PostgreSQL", "React", "Playwright", "Accessibility"].map((name) => ({
    name,
    provenance: "provided" as const,
  })),
  certificates: [
    { name: "Applied Information Technology Engineer", issuer: "IPA", provenance: "provided" },
  ],
  awards: [{ title: "VRT Product Award", awarder: "VRT Association", provenance: "provided" }],
});

function appliedResolutions(fragment: ImportFragment): Record<string, "applied"> {
  const resolved: Record<string, "applied"> = {};
  for (const section of ENTRY_SECTIONS_ORDER) {
    for (const entry of fragment[section] ?? []) {
      resolved[importEntryKey(section, entry as never)] = "applied";
    }
  }
  return resolved;
}

const VRT_MATERIAL_RESOLVED = appliedResolutions(VRT_MATERIAL_FRAGMENT);

/**
 * Pre-computed better-auth scrypt hash OF helpers/session.ts's E2E_PASSWORD
 * (`e2e-password-123`) — the same seeded-credential posture as
 * E2E_STAFF_PASSWORD_HASH there. Regenerate with:
 *   node -e "import('better-auth/crypto').then(async (m) => console.log(await m.hashPassword('e2e-password-123')))"
 */
const VRT_CANDIDATE_PASSWORD_HASH =
  "51619e8d46b73856c5d7944c8ce5d5c9:0e1364d08fcdab10d7f3e5874534520ed3a5c2b386ed0bcab0b6a8340721b7932facb74c7bbee13a8a44fe5b51aa39e7ac2115067bd30a2f007c03d624ba19a8";

/** Person + candidate-realm auth rows (sign-in only; sign-up needs a sole organization). */
async function seedCandidateIdentity(
  organizationId: string,
  name: string,
  email: string,
  /** Pin the person id where a derived pseudonymous handle prints in a shot. */
  personId?: string,
): Promise<ScenePerson> {
  return await withDb(async (client) => {
    const person = (
      await client.query<{ id: string; subject_token: string }>(
        personId === undefined
          ? `INSERT INTO persons (name, email, resume)
             VALUES ($1, $2, $3) RETURNING id, subject_token`
          : `INSERT INTO persons (name, email, resume, id)
             VALUES ($1, $2, $3, $4) RETURNING id, subject_token`,
        personId === undefined
          ? [name, email, RESUME(name)]
          : [name, email, RESUME(name), personId],
      )
    ).rows[0];
    if (person === undefined) throw new Error("candidate person seed failed");
    return await seedCandidateAuthIdentity(
      { id: person.id, subjectToken: person.subject_token, organizationId },
      name,
      email,
    );
  });
}

/** Add a candidate-realm auth identity to an existing person with no candidate-own surface. */
async function seedCandidateAuthIdentity(
  person: ScenePerson,
  name: string,
  email: string,
): Promise<ScenePerson> {
  await withDb(async (client) => {
    const user = (
      await client.query<{ id: string }>(
        `INSERT INTO candidate_auth_users (person_id, name, email, email_verified)
         VALUES ($1, $2, $3, true) RETURNING id`,
        [person.id, name, email],
      )
    ).rows[0];
    await client.query(
      `INSERT INTO candidate_auth_accounts (user_id, account_id, provider_id, password)
       VALUES ($1, $2, 'credential', $3)`,
      [user?.id, user?.id, VRT_CANDIDATE_PASSWORD_HASH],
    );
  });
  return person;
}

/**
 * Get-or-create the one extracted resume.json material for the dedicated VRT
 * candidate. The helper deliberately runs twice from seedVrtCandidateWorld:
 * a synchronous draft queues no worker. The row is a JSON Resume read in
 * place (an `inline:` ref, nothing stored), so it has nothing to hand over
 * and takes no response policy — the card draws the JSON face alone.
 */
async function seedVrtMaterialSource(candidate: ScenePerson): Promise<void> {
  const db = getDb();
  const existing = (await listImportSources(db, candidate.id)).filter(
    (source) => source.kind === "file_json_resume" && source.ref === VRT_MATERIAL_REF,
  );
  assert.ok(existing.length <= 1, "VRT material seed found duplicate fixed refs");
  const source =
    existing[0] ??
    (
      await createImportSources(db, {
        personId: candidate.id,
        sources: [
          {
            kind: "file_json_resume",
            ref: VRT_MATERIAL_REF,
            label: VRT_MATERIAL_LABEL,
            draft: {
              fragment: VRT_MATERIAL_FRAGMENT,
              resolved: VRT_MATERIAL_RESOLVED,
            },
          },
        ],
      })
    )[0];
  assert.ok(source !== undefined, "VRT material source seed failed");

  // createImportSources owns registration; pin only the VRT-visible clock
  // field after that choke so the import-date label cannot drift by run day.
  await withDb((client) =>
    client.query("UPDATE profile_import_sources SET created_at = $2 WHERE id = $1", [
      source.id,
      VRT_MATERIAL_CREATED_AT,
    ]),
  );
}

/** Global-setup assertion for the twice-run VRT material helper. */
async function assertVrtMaterialSource(candidate: ScenePerson): Promise<void> {
  const sources = (await listImportSources(getDb(), candidate.id)).filter(
    (source) => source.kind === "file_json_resume" && source.ref === VRT_MATERIAL_REF,
  );
  assert.equal(sources.length, 1, "VRT material seed must leave exactly one source");
  const source = sources[0];
  assert.ok(source !== undefined);
  assert.equal(source.label, VRT_MATERIAL_LABEL);
  assert.equal(source.status, "drafted");
  assert.equal(source.createdAt.toISOString(), VRT_MATERIAL_CREATED_AT.toISOString());
  assert.deepEqual(source.draft?.fragment, VRT_MATERIAL_FRAGMENT);
  assert.deepEqual(source.draft?.resolved, VRT_MATERIAL_RESOLVED);
  assert.equal(Object.keys(source.draft?.resolved ?? {}).length, 10);
  assert.ok(Object.values(source.draft?.resolved ?? {}).every((value) => value === "applied"));
  const disclosure = await getMaterialDisclosureOverviewForPerson(getDb(), candidate.id);
  // `private` whatever a database seeded by an earlier release still holds.
  assert.equal(disclosure?.get(source.id)?.policy ?? "private", "private");

  const counts = await withDb(async (client) => {
    const jobs = await client.query<{ count: number }>(
      `SELECT count(*)::int AS count
         FROM graphile_worker.jobs j
         JOIN graphile_worker._private_jobs p ON p.id = j.id
        WHERE j.task_identifier = 'profile_import:process_source'
          AND p.payload ->> 'sourceId' = $1`,
      [source.id],
    );
    return { jobs: jobs.rows[0]?.count ?? -1 };
  });
  assert.equal(counts.jobs, 0, "drafted VRT material must enqueue zero worker jobs");
}

// Seed both materials as drafted with their fragments applied. No worker runs in this
// suite, so a queued record would never reach the shelf or privacy controls.
const VRT_HANA_DOCUMENT_REF = "imports/vrt/hana/resume.pdf";
const VRT_HANA_DOCUMENT_THUMBNAIL_REF = "imports/vrt/hana/thumbnails/resume.png";
const VRT_HANA_DOCUMENT_LABEL = "Resume.pdf";
const VRT_HANA_PASTE_LABEL = "Introduction (pasted)";
const VRT_HANA_PASTE_CONTENT =
  "Seven years designing and operating search platforms. I write down design decisions and use data to guide discussions.";
// clock-free: fixed import instants — the shelf prints them with the year
// (profile:materials.importedAt), so the print never moves with the run day.
const VRT_HANA_DOCUMENT_CREATED_AT = new Date("2026-01-12T03:00:00.000Z");
const VRT_HANA_PASTE_CREATED_AT = new Date("2026-01-13T03:00:00.000Z");
const VRT_HANA_DOCUMENT_FRAGMENT = importFragmentWriteSchema.parse({
  skills: [{ name: "Data analysis", provenance: "provided" }],
});
const VRT_HANA_PASTE_FRAGMENT = importFragmentWriteSchema.parse({
  skills: [{ name: "Technical writing", provenance: "provided" }],
});

interface VrtHanaMaterialSpec {
  kind: "file_document" | "pasted_text";
  ref: string;
  label: string;
  content: string | null;
  fragment: ImportFragment;
  createdAt: Date;
  thumbnailRef: string | null;
  policy: "on_scheduling" | "private";
}

/** Registration order = ①'s row order (`createdAt, id`): the document, then the paste. */
const VRT_HANA_MATERIALS: readonly VrtHanaMaterialSpec[] = [
  {
    kind: "file_document",
    ref: VRT_HANA_DOCUMENT_REF,
    label: VRT_HANA_DOCUMENT_LABEL,
    content: null,
    fragment: VRT_HANA_DOCUMENT_FRAGMENT,
    createdAt: VRT_HANA_DOCUMENT_CREATED_AT,
    thumbnailRef: VRT_HANA_DOCUMENT_THUMBNAIL_REF,
    // A non-default stage: the select shows a moved value and the rail's
    // after scheduling begins line carries the material link.
    policy: "on_scheduling",
  },
  {
    kind: "pasted_text",
    ref: "",
    label: VRT_HANA_PASTE_LABEL,
    content: VRT_HANA_PASTE_CONTENT,
    fragment: VRT_HANA_PASTE_FRAGMENT,
    createdAt: VRT_HANA_PASTE_CREATED_AT,
    thumbnailRef: null,
    // The default: no policy event, absent from the rail.
    policy: "private",
  },
];

/**
 * Get-or-create hana's two materials (the seedVrtMaterialSource grammar):
 * registration through the choke, then the VRT-visible fixed columns pinned
 * after it. Deliberately re-runnable — a second run finds both rows and
 * appends no second policy event.
 */
async function seedVrtHanaMaterials(candidate: ScenePerson): Promise<void> {
  const db = getDb();
  for (const spec of VRT_HANA_MATERIALS) {
    const existing = (await listImportSources(db, candidate.id)).filter(
      (source) => source.kind === spec.kind && source.label === spec.label,
    );
    assert.ok(existing.length <= 1, `VRT hana material seed found duplicate ${spec.label}`);
    const source =
      existing[0] ??
      (
        await createImportSources(db, {
          personId: candidate.id,
          sources: [
            {
              kind: spec.kind,
              ref: spec.ref,
              label: spec.label,
              content: spec.content,
              draft: { fragment: spec.fragment, resolved: appliedResolutions(spec.fragment) },
            },
          ],
        })
      )[0];
    assert.ok(source !== undefined, `VRT hana material seed failed: ${spec.label}`);
    await withDb((client) =>
      client.query(
        `UPDATE profile_import_sources
            SET created_at = $2,
                thumbnail_status = CASE WHEN $3::text IS NULL THEN NULL ELSE 'ready' END,
                thumbnail_ref = $3
          WHERE id = $1`,
        [source.id, spec.createdAt, spec.thumbnailRef],
      ),
    );
    if (spec.policy === "private") continue;
    const disclosure = await getMaterialDisclosureOverviewForPerson(db, candidate.id);
    if (disclosure?.get(source.id)?.policy !== spec.policy) {
      await setMaterialDisclosurePolicy(db, {
        personId: candidate.id,
        actorPersonId: candidate.id,
        materialId: source.id,
        policy: spec.policy,
      });
    }
  }
}

/**
 * The objects hana's file faces fetch: the stored original at the
 * row's ref and the `ready` thumbnail at its thumbnail ref, in the VRT lane's
 * own bucket. Put at fixed keys (the presign is computed from the row's ref,
 * so `uploadFile`'s random suffix would orphan it); idempotent — a re-run
 * overwrites the same bytes.
 */
async function seedVrtHanaObjects(): Promise<void> {
  await ensureVrtBucket();
  for (const spec of VRT_HANA_MATERIALS) {
    if (hasStoredImportOriginal(spec.ref)) {
      await putVrtObject(spec.ref, VRT_ORIGINAL_PDF, "application/pdf");
    }
    if (spec.thumbnailRef !== null) {
      await putVrtObject(spec.thumbnailRef, vrtThumbnailPng(), "image/png");
    }
  }
}

/** Global-setup assertion for the twice-run hana material seed. */
async function assertVrtHanaMaterials(candidate: ScenePerson): Promise<void> {
  const sources = await listImportSources(getDb(), candidate.id);
  assert.equal(sources.length, VRT_HANA_MATERIALS.length, "hana must carry exactly two materials");
  const disclosure = await getMaterialDisclosureOverviewForPerson(getDb(), candidate.id);
  for (const [index, spec] of VRT_HANA_MATERIALS.entries()) {
    const source = sources[index];
    assert.ok(source !== undefined);
    assert.equal(source.kind, spec.kind);
    assert.equal(source.ref, spec.ref);
    assert.equal(source.label, spec.label);
    assert.equal(source.status, "drafted");
    assert.equal(source.createdAt.toISOString(), spec.createdAt.toISOString());
    assert.equal(source.thumbnailRef, spec.thumbnailRef);
    assert.equal(source.thumbnailStatus, spec.thumbnailRef === null ? null : "ready");
    // The presence pin: a `ready` thumbnail whose object is missing would
    // render as a broken <img> — a face no baseline should ever carry.
    if (hasStoredImportOriginal(spec.ref)) {
      const original = await headVrtObject(spec.ref);
      assert.equal(original.contentType, "application/pdf");
      assert.equal(original.contentLength, VRT_ORIGINAL_PDF.byteLength);
    }
    if (spec.thumbnailRef !== null) {
      const thumbnail = await headVrtObject(spec.thumbnailRef);
      assert.equal(thumbnail.contentType, "image/png");
      // The encoder is deterministic within one process and the put above
      // precedes this head, so the stored length must be THIS run's — a
      // truncated or failed put is red.
      assert.equal(thumbnail.contentLength, vrtThumbnailPng().byteLength);
    }
    assert.deepEqual(source.draft?.fragment, spec.fragment);
    assert.ok(Object.values(source.draft?.resolved ?? {}).every((value) => value === "applied"));
    assert.equal(disclosure?.get(source.id)?.policy ?? "private", spec.policy);
    const counts = await withDb(async (client) => {
      const jobs = await client.query<{ count: number }>(
        `SELECT count(*)::int AS count
           FROM graphile_worker.jobs j
           JOIN graphile_worker._private_jobs p ON p.id = j.id
          WHERE j.task_identifier = 'profile_import:process_source'
            AND p.payload ->> 'sourceId' = $1`,
        [source.id],
      );
      const policyEvents = await client.query<{ count: number }>(
        `SELECT count(*)::int AS count
           FROM material_consent_records
          WHERE material_id = $1 AND kind = 'policy_set'`,
        [source.id],
      );
      // The seed-order pin: any other stream row (company_granted, …) or a
      // per-material disclosure event means a fire point opened the material.
      const opens = await client.query<{ count: number }>(
        `SELECT (SELECT count(*) FROM material_consent_records
                  WHERE material_id = $1 AND kind <> 'policy_set')::int
              + (SELECT count(*) FROM disclosure_events WHERE material_id = $1)::int AS count`,
        [source.id],
      );
      return {
        jobs: jobs.rows[0]?.count ?? -1,
        policyEvents: policyEvents.rows[0]?.count ?? -1,
        opens: opens.rows[0]?.count ?? -1,
      };
    });
    assert.equal(counts.jobs, 0, "drafted hana material must enqueue zero worker jobs");
    assert.equal(
      counts.policyEvents,
      spec.policy === "private" ? 0 : 1,
      "twice-run hana material seed must append at most one policy event",
    );
    assert.equal(
      counts.opens,
      0,
      "hana material must stay closed — seed it after the scenes (the slot scene is a fire point)",
    );
  }
}

/**
 * Seed the candidate organization AFTER the staff walk captured its session
 * (signInStaff resolves "the" organization with LIMIT 1, so the second
 * organization must not exist yet at that point).
 */
const DAY = 86_400_000;
const MINUTE = 60_000;

export async function seedVrtCandidateWorld(): Promise<void> {
  process.env.DATABASE_URL = E2E_DATABASE_URL;
  const db = getDb();
  // Every candidate-chapter backdate hangs off the JST day head:
  // reports renders in the person's saved zone ?? UTC (report.server.ts) and
  // Hana saves none, so a run-wall-clock backdate crossed its rendered UTC
  // date boundary at 09:00 JST; anchored instants are constant per run day.
  const anchor = vrtDayAnchor();
  const slotScene = vrtCandidateSlotScene(anchor);
  const org2 = await withDb(
    async (client) =>
      (
        await client.query<{ id: string }>(
          // Explicit opt-out: TOTP-less staff sessions.
          "INSERT INTO organizations (name, require_staff_two_factor) " +
            "VALUES ('VRT Hiring', false) RETURNING id",
        )
      ).rows[0]?.id as string,
  );
  const hana = await seedCandidateIdentity(org2, VRT_CANDIDATE_NAME, VRT_CANDIDATE_EMAIL);
  const ready = await seedCandidateIdentity(org2, VRT_ONBOARDING_NAME, VRT_ONBOARDING_EMAIL);
  const sender = await withDb(async (client) => {
    const row = (
      await client.query<{ id: string; subject_token: string }>(
        `INSERT INTO persons (name, email, resume)
         VALUES ($1, 'vrt-cand-staff@example.com', $2) RETURNING id, subject_token`,
        [VRT_MATERIAL_CANDIDATE_NAME, RESUME(VRT_MATERIAL_CANDIDATE_NAME)],
      )
    ).rows[0];
    if (row === undefined) throw new Error("sender seed failed");
    // The scouting staff member is a member of org2 (a member, not an admin, so
    // no staff face of org2 changes); the SRE job's owner row that gives them
    // the company's voice in that chat is written once the job rows
    // exist, right before the scout scene below.
    await client.query(
      `INSERT INTO org_memberships (organization_id, person_id, role, onboarded_at)
       VALUES ($1, $2, 'member', now()) ON CONFLICT DO NOTHING`,
      [org2, row.id],
    );
    return { id: row.id, subjectToken: row.subject_token };
  });
  // The market snapshot counts every person for a posting without axes. Reuse
  // this chapter's otherwise unshot sender person for the dedicated material
  // auth identity so adding the /profile scene cannot move /report by +1.
  const materialCandidate = await seedCandidateAuthIdentity(
    { ...sender, organizationId: org2 },
    VRT_MATERIAL_CANDIDATE_NAME,
    VRT_MATERIAL_CANDIDATE_EMAIL,
  );

  // Complete onboarding before the main candidate signs in. Use a fixed timestamp for
  // repeatable fixtures.
  await withDb((client) =>
    client.query(
      "UPDATE persons SET onboarded_at = $2::timestamptz - interval '20 days' WHERE id = $1",
      [hana.id, anchor.toISOString()],
    ),
  );
  await withDb((client) =>
    client.query(
      "UPDATE persons SET onboarded_at = $2::timestamptz - interval '20 days' WHERE id = $1",
      [materialCandidate.id, anchor.toISOString()],
    ),
  );
  await seedVrtMaterialSource(materialCandidate);
  await seedVrtMaterialSource(materialCandidate);
  await assertVrtMaterialSource(materialCandidate);

  // Use separate accounts for each phone state so screenshots cannot advance one
  // another's setup. Keep pending verification valid relative to the run clock.
  const phoneFull = await seedCandidateIdentity(org2, VRT_PHONE_FULL_NAME, VRT_PHONE_FULL_EMAIL);
  const phoneAuth = await seedCandidateIdentity(org2, VRT_PHONE_AUTH_NAME, VRT_PHONE_AUTH_EMAIL);
  const phoneCode = await seedCandidateIdentity(org2, VRT_PHONE_CODE_NAME, VRT_PHONE_CODE_EMAIL);
  await withDb(async (client) => {
    for (const id of [phoneFull.id, phoneAuth.id, phoneCode.id]) {
      await client.query(
        "UPDATE persons SET onboarded_at = $2::timestamptz - interval '20 days' WHERE id = $1",
        [id, anchor.toISOString()],
      );
    }
    await client.query(
      `UPDATE persons SET phone = '+819011112222',
         phone_contact_use = true
       WHERE id = $1`,
      [phoneFull.id],
    );
    await client.query(
      `UPDATE persons SET phone = '+819033334444',
         phone_contact_use = false
       WHERE id = $1`,
      [phoneAuth.id],
    );
    await client.query(
      `INSERT INTO phone_verification_requests (person_id, phone, code_hash, contact_use, expires_at)
       VALUES ($1, '+819055556666', 'vrt-fixed-hash-never-verified', true, now() + interval '10 minutes')`,
      [phoneCode.id],
    );
  });

  // (enableVrt2faOnPersona below arms “Yu Ono” after its session capture.)

  // Seed persistent SMS enrollment states on separate accounts. Drive transient input and
  // completion steps in the browser because they depend on the interaction.
  const twoFaOn = await seedCandidateIdentity(org2, VRT_2FA_ON_NAME, VRT_2FA_ON_EMAIL);
  const twoFaCode = await seedCandidateIdentity(org2, VRT_2FA_CODE_NAME, VRT_2FA_CODE_EMAIL);
  const twoFaSetup = await seedCandidateIdentity(org2, VRT_2FA_SETUP_NAME, VRT_2FA_SETUP_EMAIL);
  // completion view: one persona PER PROJECT (its drive mutates + session-rotates).
  const twoFaDoneIds: string[] = [];
  for (const email of Object.values(VRT_2FA_DONE_EMAILS)) {
    twoFaDoneIds.push((await seedCandidateIdentity(org2, VRT_2FA_DONE_NAME, email)).id);
  }
  await withDb(async (client) => {
    for (const id of [twoFaOn.id, twoFaCode.id, twoFaSetup.id, ...twoFaDoneIds]) {
      await client.query(
        "UPDATE persons SET onboarded_at = $2::timestamptz - interval '20 days' WHERE id = $1",
        [id, anchor.toISOString()],
      );
    }
    await client.query(
      `UPDATE persons SET phone = '+819077778888',
         phone_contact_use = true
       WHERE id = $1`,
      [twoFaOn.id],
    );
    // NOTE: two_factor_enabled is deliberately NOT set here — global setup
    // captures this persona's session over the real /signin first (a 2FA-on
    // account would land on the SMS challenge instead of a session), then
    // arms the factor via enableVrt2faOnPersona(). The captured session row
    // survives the flip.
    // An in-flight enrollment: second-factor row minted (not enabled) and
    // the input lane's pending request open — the code stage on any load.
    await client.query(
      `INSERT INTO candidate_auth_two_factors (user_id, secret, backup_codes)
       SELECT id, 'vrt-opaque-secret', 'vrt-opaque-codes' FROM candidate_auth_users
        WHERE person_id = $1`,
      [twoFaCode.id],
    );
    await client.query(
      `INSERT INTO phone_verification_requests (person_id, phone, code_hash, contact_use, expires_at)
       VALUES ($1, '+819088889999', 'vrt-fixed-hash-never-verified', false, now() + interval '10 minutes')`,
      [twoFaCode.id],
    );
  });

  // --- jobs (fixed ids, fixed titles, relative publish dates) ---------------
  // The server clock drives `newLast7Days`, even when the browser clock
  // is frozen. This candidate has no saved frame, so jobs from other
  // chapters count too. The baseline shows +4 for this SRE job, the staff
  // chapter's Customer Success job and two search jobs. Those jobs are
  // backdated by three or five days. The find job is seven days before
  // the anchor, outside the rolling window.
  for (const [id, title, days] of [
    [VRT_CAND_JOB_ENGAGEMENT_ID, "Product Manager", 12],
    [VRT_CAND_JOB_CONVERSATION_ID, "SRE", 5],
    [VRT_CAND_JOB_MUTUAL_ID, "Data Engineer", 9],
    [VRT_CAND_JOB_APPLY_ID, "ML Engineer", 8],
  ] as const) {
    await seedScenePublishedJob({
      organizationId: org2,
      title,
      orgName: "VRT Hiring",
      description: "Job posting for candidate journeys.",
      id,
      publishedDaysAgo: days,
      anchor,
    });
  }

  // The ML Engineer seat is closed: Hana's `/search/:jobId` on it is
  // the closed face. The job stays published but leaves the market list and
  // the counts, as every job that stopped recruiting does.
  await withDb((client) =>
    client.query(
      `INSERT INTO requisitions (organization_id, job_id, state) VALUES ($1, $2, 'closed')`,
      [org2, VRT_CAND_JOB_APPLY_ID],
    ),
  );

  // --- profile + conditions (the /profile and /conditions shots) ---
  const record = await getCandidateProfile(db, hana.id);
  if (record === null) throw new Error("hana has no profile");
  await saveCandidateProfile(db, {
    personId: hana.id,
    expectedVersion: record.version,
    resume: {
      ...record.resume,
      basics: {
        name: VRT_CANDIDATE_NAME,
        summary:
          "Seven years building search platforms and data products. I explain design choices clearly.",
      },
      work: [
        {
          name: "Prior Inc.",
          position: "Senior Software Engineer",
          startDate: "2022-04",
          current: true,
          summary: "Designed and operated search infrastructure.",
          provenance: "provided",
        },
        {
          name: "First Inc.",
          position: "Software Engineer",
          startDate: "2019-04",
          endDate: "2022-03",
          provenance: "provided",
        },
      ],
      skills: [
        { name: "TypeScript", provenance: "provided" },
        { name: "PostgreSQL", provenance: "provided" },
        { name: "Search infrastructure", provenance: "provided" },
      ],
    },
  });
  // openToWork mobility (the conditions panel's intent radio + reports status).
  await seedReportState({ candidate: hana, state: "normal" });

  // --- scenes through the shared R0 builders --------------------------------
  // engagement + slot decision: applied 8 days ago, two future proposals.
  await seedApplicationWithSlot({
    candidate: hana,
    jobId: VRT_CAND_JOB_ENGAGEMENT_ID,
    appliedDaysAgo: 8,
    anchor,
    candidacyId: VRT_CAND_CANDIDACY_ID,
    // The run day's slot scene, the same one the availability windows below
    // are written from: the slot card filters proposals against the
    // candidate's availability, so two anchors would render the none-fit
    // face instead of choosable options.
    slots: [...slotScene.proposals],
  });
  // One chat per candidate–company pair (product canon §3 6.): the mutual
  // pair (the reports mutual stage + a second engagement) completes FIRST and
  // its completion opens the pair's chat on the mutual's job (ADR-0142); the
  // SRE scout then lands in that same chat as its next topic and stays
  // untriaged (no person-side strong verb on SRE) — a room to read, never a
  // decision. Pin the chat's birth to the completing verb's backdated
  // instant (daysAgo:5 off the anchor) and the topic instants beside it, so
  // latest_event_at, the topic history and every relative-time label derived
  // from them stay the fixed-instant discipline instead of the seed run's
  // own clock; the topic turn sits one minute before the scout's message so
  // the room's record reads turn → message.
  await seedMutualScene({
    candidate: hana,
    staffToken: sender.subjectToken,
    jobId: VRT_CAND_JOB_MUTUAL_ID,
    daysAgo: 5,
    anchor,
  });
  // The sender owns the SRE job: the company's voice in its chat is the job's
  // staff and the admins who can see it. Written here, after the
  // jobs loop created the row the assignment references.
  await withDb((client) =>
    client.query(
      `INSERT INTO job_staff_assignments (organization_id, job_id, person_id, role)
       VALUES ($1, $2, $3, 'owner') ON CONFLICT DO NOTHING`,
      [org2, VRT_CAND_JOB_CONVERSATION_ID, sender.id],
    ),
  );
  // An untriaged received scout (no person-side strong verb).
  await seedConversationScene({
    candidate: hana,
    senderPersonId: sender.id,
    jobId: VRT_CAND_JOB_CONVERSATION_ID,
    body: "Your background stood out for our SRE role. Would you like to start our reliability team?",
    daysAgo: 4,
    anchor,
  });
  await withDb(async (client) => {
    const birth = new Date(anchor.getTime() - 5 * DAY);
    const scoutMessageTime = anchor.getTime() - 4 * DAY;
    const turn = new Date(scoutMessageTime - MINUTE);
    await client.query(
      `UPDATE threads SET created_at = $1
        WHERE id IN (SELECT thread_id FROM thread_topics WHERE kind = 'job' AND ref = $2)
          AND id IN (SELECT thread_id FROM thread_participants WHERE person_id = $3)`,
      [birth, VRT_CAND_JOB_MUTUAL_ID, hana.id],
    );
    await client.query(
      `UPDATE thread_topics SET opened_at = $1
        WHERE kind = 'job' AND ref = $2
          AND thread_id IN (SELECT thread_id FROM thread_participants WHERE person_id = $3)`,
      [birth, VRT_CAND_JOB_MUTUAL_ID, hana.id],
    );
    await client.query(
      `UPDATE thread_topics SET opened_at = $1
        WHERE kind = 'job' AND ref = $2
          AND thread_id IN (SELECT thread_id FROM thread_participants WHERE person_id = $3)`,
      [turn, VRT_CAND_JOB_CONVERSATION_ID, hana.id],
    );
  });
  // agreement decision (ADR-0229): the company recorded an agreement
  // independent of a job posting on hana's mutual chat and the answer is still open —
  // home / /decisions / the panel render the agreement card (recorded line,
  // the chat's door, proceed / decline). ONE open row per pair; anchored
  // instant (its only rendered date is the shared “Received on …” line,
  // masked by decisionDateMasks). Nothing of the terms is written.
  await withDb(async (client) => {
    await client.query(
      `INSERT INTO agreements
         (organization_id, person_id, thread_id, origin, recorded_by_person_id, recorded_at)
       SELECT t.organization_id, $1, t.id, 'chat', $2, $3
         FROM threads t
        WHERE t.organization_id = $4 AND t.closed_at IS NULL
          AND t.id IN (SELECT thread_id FROM thread_participants WHERE person_id = $1)
        LIMIT 1`,
      [hana.id, sender.id, new Date(anchor.getTime() - 3 * DAY), org2],
    );
  });
  // --- settings furniture ---------------------------------------------------
  // availability: the windows containing the proposed slots (the same slot
  // scene — the fit filter must see both proposals inside).
  await withDb((client) =>
    client.query(
      `INSERT INTO availability_slots (person_id, starts_at, ends_at, source, created_at)
       VALUES ($1, $2::timestamptz, $3::timestamptz, 'manual', now() - interval '3 days'),
              ($1, $4::timestamptz, $5::timestamptz, 'manual', now() - interval '2 days')`,
      [
        hana.id,
        slotScene.availability[0].startsAt.toISOString(),
        slotScene.availability[0].endsAt.toISOString(),
        slotScene.availability[1].startsAt.toISOString(),
        slotScene.availability[1].endsAt.toISOString(),
      ],
    ),
  );
  // The AI tab's key rows are the EE bundle's fragment: this
  // build draws none, so the world seeds no credential for Hana.
  // MCP consent screen: the fixed OAuth client the signed query
  // (VRT_CONSENT_QUERY) names, so `/oauth/consent` renders the full
  // 17-string default grant deterministically (the views, the acts, and the
  // return host "claude.ai" beside the title). The loader reads the client row for its
  // name and the grant from the signed URL, so every theme/viewport shot
  // shares one query.
  await withDb((client) =>
    client.query(
      `INSERT INTO candidate_auth_oauth_clients (name, client_id, redirect_uris, disabled)
       VALUES ('Claude', $1, ARRAY[$2::text], false)`,
      [VRT_CONSENT_CLIENT_ID, VRT_CONSENT_REDIRECT_URI],
    ),
  );
  await seedVrtEquippedSettings(twoFaOn, anchor);
  // privacy: one standing consent grant (the fold renders an active state).
  // A grant to one's own organization is refused, so the grantee is the staff
  // chapter's organization — a pure organization-2-side record that no employer
  // shot reads.
  const org1 = await withDb(
    async (client) =>
      (await client.query<{ id: string }>("SELECT id FROM organizations WHERE name = 'VRT Inc.'"))
        .rows[0]?.id as string,
  );
  await grantConsent(db, {
    personId: hana.id,
    actorPersonId: hana.id,
    granteeOrganizationId: org1,
    level: "anonymous",
  });
  // privacy: one ACTIVE excluded company designation so ③ renders a populated state.
  // The designated org is the same fixed staff-chapter organization — an
  // independent axis from the consent grant above, and the row renders only
  // the designation-time snapshot name (no dates), so no mask is needed.
  await addCandidateRefusal(db, {
    personId: hana.id,
    refusedOrgId: org1,
  });
  // Two materials on the shelf and on /privacy ① (twice-run,
  // asserted). AFTER every scene on purpose: `proposeInterviewSlot` is a
  // fire point (`recordMaterialAutoOpens`, packages/db material-disclosure.ts)
  // that opens an on_scheduling material to the pair's organization and
  // writes company_granted + disclosure_events + history rows — seeded before
  // the slot scene, the document would land on ② and on the ledger. Policy
  // changes are non-retroactive (D-002), so seeding after the scenes keeps
  // the rows closed; the assertion below pins that ordering.
  await seedVrtHanaMaterials(hana);
  await seedVrtHanaMaterials(hana);
  await seedVrtHanaObjects();
  await assertVrtHanaMaterials(hana);

  // --- the /ready candidate: ZERO work entries (/ready
  // shows the no-material guidance, /profile the skip footer), conditions on,
  // NOT onboarded.
  await seedReportState({ candidate: ready, state: "quiet" });

  // Keep the incomplete and ready onboarding examples on different people so preparing
  // one cannot change the other's footer.
  const material = await seedCandidateIdentity(
    org2,
    VRT_ONBOARDING_MATERIAL_NAME,
    VRT_ONBOARDING_MATERIAL_EMAIL,
  );

  // The legal arm's revision persona: “Soroi Mori” holds both documents
  // at a SUPERSEDED identifier, so the MW_LEGAL_*-configured VRT server reads
  // her stale and — with the terms RECONSENT flag — draws the revision's
  // consent face. The community server is unconfigured and never reads this
  // table (ADR-0201 fail-dark), so every existing shot of hers is untouched.
  // Appended the way the e2e revision walk stands in for an operator version
  // bump: a direct INSERT (the append-only trigger forbids only UPDATE/DELETE).
  await withDb((client) =>
    client.query(
      `INSERT INTO legal_acceptances
         (provenance, occurred_at, person_token, realm, document_kind, document_version, document_url, entrance)
       VALUES ('provided', $2::timestamptz - interval '40 days', $1, 'candidate', 'terms', $3, $4, 'email'),
              ('provided', $2::timestamptz - interval '40 days', $1, 'candidate', 'privacy', $3, $5, 'email')`,
      [
        material.subjectToken,
        anchor.toISOString(),
        VRT_LEGAL_SUPERSEDED_VERSION,
        VRT_LEGAL_TERMS_URL,
        VRT_LEGAL_PRIVACY_URL,
      ],
    ),
  );
  await seedReportState({ candidate: material, state: "quiet" });
  await seedProfileWork({
    candidate: material,
    name: "Prior Inc.",
    position: "Software Engineer",
  });
  const materialRecord = await getCandidateProfile(db, material.id);
  if (materialRecord === null) throw new Error("onboarding material persona has no profile");
  if ((materialRecord.resume.desiredLocations?.length ?? 0) === 0) {
    await saveCandidateProfile(db, {
      personId: material.id,
      expectedVersion: materialRecord.version,
      resume: { ...materialRecord.resume, desiredLocations: ["JP-13"] },
    });
  }
}

// Use a separate organization for search, job and conversation views. Preserve
// alternating speakers and adjacent agent messages because grouping depends on their
// order.

export const VRT_SEARCH_CANDIDATE_EMAIL = "vrt-seeker@example.com";
/** Fixed id: this person's pseudonymous handle prints on the staff match band. */
const VRT_SEARCH_SEEKER_ID = "00000000-0000-4000-8000-000000000305";
const VRT_SEARCH_CANDIDATE_NAME = "Mirai Ito";

/** Fixed page ids — the URLs are stable across runs by construction. */
export const VRT_SRCH_JOB_DETAIL_ID = "00000000-0000-4000-8000-000000000601";
const VRT_SRCH_JOB_CONVERSATION_ID = "00000000-0000-4000-8000-000000000602";
const VRT_SRCH_JOB_DATA_ID = "00000000-0000-4000-8000-000000000603";
const VRT_SRCH_JOB_FRONT_ID = "00000000-0000-4000-8000-000000000604";
/** The scout-room shot's stable URL identity (/conversations/<id>). */
export const VRT_SRCH_THREAD_ID = "00000000-0000-4000-8000-000000000701";
/** The agreed-terms room: a second company's chat with the seeker whose topic became the agreement. */
export const VRT_SRCH_AGREED_THREAD_ID = "00000000-0000-4000-8000-000000000702";
/** The job that chat was born on (the “History” line and the birth topic). */
const VRT_SRCH_AGREED_JOB_ID = "00000000-0000-4000-8000-000000000605";

/** The captured search-world candidate session (global-setup.vrt.ts writes it). */
export const VRT_SEARCH_STORAGE_STATE = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  ".auth",
  "vrt-seeker.json",
);

/** Statutory-complete posting for the /search/:jobId body (skill axes included). */
const SRCH_DETAIL_POSTING = JSON.stringify({
  schemaVersion: JOB_POSTING_VERSION,
  title: "Backend Engineer",
  description:
    "Design and build our product backend. Our next projects are modernizing payments and improving search API performance. We document the reasoning behind our design choices.",
  hiringOrganization: { name: "VRT Search" },
  contact: { phone: "03-1234-5678", email: "recruit@vrt.example", note: "Direct recruiting line" },
  employmentType: "FULL_TIME",
  jobLocation: "JP-13",
  remote: "hybrid",
  baseSalary: { currency: "JPY", min: 8_000_000, max: 13_000_000, unit: "YEAR" },
  skillRequirements: [
    { name: "TypeScript", necessity: "required" },
    { name: "PostgreSQL", necessity: "required" },
    { name: "Kubernetes", necessity: "preferred" },
  ],
  laborConditions: {
    placeOfWork: "Head office, 1-1-1 Marunouchi, Chiyoda, Tokyo",
    placeOfWorkChangeScope: "Any company office",
    workScopeChange: "Any duties assigned by the company",
    contractPeriod: { type: "indefinite" },
    probation: { exists: true, detail: "Three months on the same terms" },
    workingHours: { start: "09:00", end: "18:00", breakMinutes: 60, overtime: true },
    socialInsurance: ["health_insurance", "employees_pension"],
    smokingPolicy: { measures: "no_smoking_indoors" },
  },
});

/** Browse-facing sibling postings (same organization — the detail page's other jobs). */
const srchPosting = (input: {
  title: string;
  description: string;
  min: number;
  max: number;
}): string =>
  JSON.stringify({
    schemaVersion: JOB_POSTING_VERSION,
    title: input.title,
    description: input.description,
    hiringOrganization: { name: "VRT Search" },
    employmentType: "FULL_TIME",
    jobLocation: "JP-13",
    baseSalary: { currency: "JPY", min: input.min, max: input.max, unit: "YEAR" },
  });

/** The calendar row whose grant died: the two-button shape, with an address that has no break. */
export const VRT_EQUIPPED_DEAD_CALENDAR_EMAIL = "nidan.yuu.archive.2019.backup@example.com";
/** A connected AI whose name holds one long word. */
export const VRT_EQUIPPED_LONG_CLIENT_NAME = "Internationalization Assistant for Recruiting";

/**
 * What “Yu Ono” holds besides the second factor, so her settings tabs draw
 * the rows a person with belongings meets: three passkeys (an ordinary name,
 * a long one that breaks only at hyphens, none), two connected AIs, two
 * delivery endpoints (one that a connected AI registered, at an address with
 * no place to break, and one with no recorded app that the breaker stopped),
 * two calendar connections (a live one and one whose grant died), one browser
 * that receives push, and both legal documents accepted at the version the
 * legal arm's server is configured at — that server is where the calendar
 * and notification rows draw, and it would otherwise send her to the
 * consent face. The addresses and the client names are the kind a person
 * types or a client registers: nobody chooses their length or where they
 * break. A passkey's name is not typed on any screen — registration stores
 * none — but the stored value is free, so the rows hold names a row can be
 * handed. Every
 * printed date is fixed and renders with its year. The token strings are
 * opaque and never rendered; no face the lane opens uses them.
 */
async function seedVrtEquippedSettings(person: ScenePerson, anchor: Date): Promise<void> {
  await withDb(async (client) => {
    const user = (
      await client.query<{ id: string }>(
        "SELECT id FROM candidate_auth_users WHERE person_id = $1",
        [person.id],
      )
    ).rows[0];
    if (user === undefined) throw new Error("equipped persona has no candidate auth user");
    for (const [name, credential, createdAt] of [
      ["MacBook Pro", "vrt-opaque-credential-1", "2026-02-03T01:00:00.000Z"],
      [
        "yubikey-5c-nfc-backup-office-desk-drawer",
        "vrt-opaque-credential-2",
        "2026-02-04T01:00:00.000Z",
      ],
      [null, "vrt-opaque-credential-3", "2026-02-05T01:00:00.000Z"],
    ] as const) {
      await client.query(
        `INSERT INTO candidate_auth_passkeys
           (name, public_key, user_id, credential_id, counter, device_type, backed_up, created_at)
         VALUES ($1, 'vrt-opaque-public-key', $2, $3, 0, 'multiDevice', true, $4)`,
        [name, user.id, credential, createdAt],
      );
    }
    // A connection is a live refresh token (`listOAuthConnectionsForPerson`).
    // “Claude” is the consent face's client, seeded above.
    await client.query(
      `INSERT INTO candidate_auth_oauth_clients (name, client_id, redirect_uris, disabled)
       VALUES ($1, 'vrt-equipped-client', ARRAY['https://example.invalid/callback'], false)`,
      [VRT_EQUIPPED_LONG_CLIENT_NAME],
    );
    for (const [clientId, token, createdAt] of [
      [VRT_CONSENT_CLIENT_ID, "vrt-opaque-refresh-1", "2026-01-15T03:00:00.000Z"],
      ["vrt-equipped-client", "vrt-opaque-refresh-2", "2026-03-02T03:00:00.000Z"],
    ] as const) {
      await client.query(
        `INSERT INTO candidate_auth_oauth_refresh_tokens
           (token, client_id, user_id, expires_at, created_at, scopes)
         VALUES ($1, $2, $3, now() + interval '10 years', $4, ARRAY['openid'])`,
        [token, clientId, user.id, createdAt],
      );
    }
    // The signing secrets are opaque and never rendered.
    for (const [url, registeredClientId, autoDisabledAt, createdAt] of [
      [
        "https://hooks.example.invalid/matchwire/notifications/receiver-0123456789abcdef0123456789abcdef",
        "vrt-equipped-client",
        null,
        "2026-03-03T03:00:00.000Z",
      ],
      [
        "https://automation.example.invalid/hooks/matchwire",
        null,
        "2026-03-20T03:00:00.000Z",
        "2026-02-20T03:00:00.000Z",
      ],
    ] as const) {
      await client.query(
        `INSERT INTO person_webhook_endpoints
           (person_id, url, secret, registered_client_id, active, auto_disabled_at, created_at)
         VALUES ($1, $2, 'mw_whsec_vrt-opaque', $3, $4, $5, $6)`,
        [person.id, url, registeredClientId, autoDisabledAt === null, autoDisabledAt, createdAt],
      );
    }
    for (const [account, email, invalidAt] of [
      ["vrt-equipped-account-1", VRT_2FA_ON_EMAIL, null],
      ["vrt-equipped-account-2", VRT_EQUIPPED_DEAD_CALENDAR_EMAIL, "2026-04-20T03:00:00.000Z"],
    ] as const) {
      await client.query(
        `INSERT INTO person_calendar_connections
           (person_id, provider, external_account_id, account_email, access_token, invalid_at)
         VALUES ($1, 'google_calendar', $2, $3, 'vrt-opaque', $4)`,
        [person.id, account, email, invalidAt],
      );
    }
    await client.query(
      `INSERT INTO push_subscriptions
         (person_id, endpoint, p256dh, auth, user_agent, last_used_at, created_at)
       VALUES ($1, 'https://push.example.invalid/vrt-equipped', 'vrt-opaque', 'vrt-opaque', $2,
               '2026-03-12T03:00:00.000Z', '2026-02-10T03:00:00.000Z')`,
      [
        person.id,
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36",
      ],
    );
    await client.query(
      `INSERT INTO legal_acceptances
         (provenance, occurred_at, person_token, realm, document_kind, document_version, document_url, entrance)
       VALUES ('provided', $2::timestamptz - interval '20 days', $1, 'candidate', 'terms', $3, $4, 'email'),
              ('provided', $2::timestamptz - interval '20 days', $1, 'candidate', 'privacy', $3, $5, 'email')`,
      [
        person.subjectToken,
        anchor.toISOString(),
        VRT_LEGAL_VERSION,
        VRT_LEGAL_TERMS_URL,
        VRT_LEGAL_PRIVACY_URL,
      ],
    );
  });
}

/**
 * Arm “Yu Ono”'s SMS second factor AFTER global setup captured its
 * session: a 2FA-on account cannot pass the real /signin walk (the password
 * leg lands on the SMS challenge, not a session), so the capture runs
 * against the unarmed account and this flip follows — the captured session
 * row survives it. The seeded twoFactor strings are opaque (never
 * rendered); the enabled face reads only the user flag.
 */
export async function enableVrt2faOnPersona(): Promise<void> {
  await withDb(async (client) => {
    await client.query(
      `UPDATE candidate_auth_users SET two_factor_enabled = true
        WHERE email = $1`,
      [VRT_2FA_ON_EMAIL],
    );
    await client.query(
      `INSERT INTO candidate_auth_two_factors (user_id, secret, backup_codes)
       SELECT id, 'vrt-opaque-secret', 'vrt-opaque-codes' FROM candidate_auth_users
        WHERE email = $1
          AND NOT EXISTS (
            SELECT 1 FROM candidate_auth_two_factors f
              JOIN candidate_auth_users u ON u.id = f.user_id
             WHERE u.email = $1
          )`,
      [VRT_2FA_ON_EMAIL],
    );
  });
}

/**
 * Give “Toru Ono”'s captured session the start pass, AFTER global setup
 * captured it: the code stage answers only a session that passed the start,
 * and the pass names the session the capture made. The pass names the
 * persona's seeded registration row and outlives any run, so the code stage
 * is on screen on every load. The identifier is the app's
 * `CANDIDATE_SMS_ENROLL_START_PASS_PREFIX` plus the SMS code rows' key; a
 * drift shows as this shot losing its code stage.
 */
export async function armVrt2faCodeStartPass(): Promise<void> {
  await withDb(async (client) => {
    await client.query(
      `INSERT INTO candidate_auth_verifications (identifier, value, expires_at)
       SELECT 'sms-enroll-start:' || u.id::text || '!' || s.id::text, f.id::text, now() + interval '7 days'
         FROM candidate_auth_users u
         JOIN candidate_auth_sessions s ON s.user_id = u.id
         JOIN candidate_auth_two_factors f ON f.user_id = u.id
        WHERE u.email = $1`,
      [VRT_2FA_CODE_EMAIL],
    );
  });
}

/** A passkey named with one unbroken word: nobody types a passkey's name on a screen, but a stored one can be any string. */
const VRT_ORG_EQUIPPED_UNBROKEN_PASSKEY_NAME = "yubikey5cnfcbackupofficedeskdrawerspare1";
/** The staff calendar row whose grant died: the two-button shape, with an address that has no break. */
const VRT_ORG_EQUIPPED_DEAD_CALENDAR_EMAIL = "douryou.saburou.archive.2019.backup@example.com";
/** The Google Drive source whose grant died, connected under an address that has no break. */
const VRT_ORG_EQUIPPED_DEAD_SOURCE_LABEL =
  "recruiting.shared.drive.archive.2019.backup@example.com";
/** The Notion source's workspace name, holding one long word. */
const VRT_ORG_EQUIPPED_SOURCE_LABEL = "Internationalization Recruiting Workspace";

/**
 * What the admin “Saburo Sato” holds, so his settings tabs draw the rows a
 * staff member with belongings meets: three passkeys (an ordinary name, one
 * unbroken word, none), two connected AIs, two calendar connections and the
 * organization's two import sources (of each, a live one and one whose grant
 * died), one browser that receives push, and both legal documents accepted
 * at the version the legal arm's server is configured at — that server is
 * where the connection and notification rows draw, and it would otherwise
 * send him to the consent face. Called AFTER global setup captured his
 * session: the passkeys and the connected AIs hang off his staff auth row,
 * which the sign-in walk creates. The import sources are the organization's,
 * so every member's connections tab would list them — on a server that
 * carries the sources' clients, which the community server does not. Every
 * printed date is fixed and renders with its year. The token strings are
 * opaque and never rendered; no face the lane opens uses them.
 */
export async function equipVrtOrgAdmin(): Promise<void> {
  await withDb(async (client) => {
    const admin = (
      await client.query<{
        id: string;
        person_id: string;
        organization_id: string;
        subject_token: string;
      }>(
        `SELECT u.id, u.person_id, u.organization_id, p.subject_token
           FROM staff_auth_users u JOIN persons p ON p.id = u.person_id
          WHERE u.email = $1`,
        [VRT_ORG_ADMIN_EMAIL],
      )
    ).rows[0];
    if (admin === undefined) throw new Error("equip the org admin after his sign-in walk");
    for (const [name, credential, createdAt] of [
      ["MacBook Pro", "vrt-org-opaque-credential-1", "2026-02-03T01:00:00.000Z"],
      [
        VRT_ORG_EQUIPPED_UNBROKEN_PASSKEY_NAME,
        "vrt-org-opaque-credential-2",
        "2026-02-04T01:00:00.000Z",
      ],
      [null, "vrt-org-opaque-credential-3", "2026-02-05T01:00:00.000Z"],
    ] as const) {
      await client.query(
        `INSERT INTO staff_auth_passkeys
           (name, public_key, user_id, credential_id, counter, device_type, backed_up, created_at)
         VALUES ($1, 'vrt-opaque-public-key', $2, $3, 0, 'multiDevice', true, $4)`,
        [name, admin.id, credential, createdAt],
      );
    }
    // A connection is a live refresh token (`listOAuthConnectionsForOrganization`).
    // “Claude” is the staff consent face's client, seeded with the staff world.
    await client.query(
      `INSERT INTO staff_auth_oauth_clients (name, client_id, redirect_uris, disabled)
       VALUES ($1, 'vrt-org-equipped-client', ARRAY['https://example.invalid/callback'], false)`,
      [VRT_EQUIPPED_LONG_CLIENT_NAME],
    );
    for (const [clientId, token, createdAt] of [
      [VRT_ORG_CONSENT_CLIENT_ID, "vrt-org-opaque-refresh-1", "2026-01-15T03:00:00.000Z"],
      ["vrt-org-equipped-client", "vrt-org-opaque-refresh-2", "2026-03-02T03:00:00.000Z"],
    ] as const) {
      await client.query(
        `INSERT INTO staff_auth_oauth_refresh_tokens
           (token, client_id, user_id, expires_at, created_at, scopes)
         VALUES ($1, $2, $3, now() + interval '10 years', $4, ARRAY['openid'])`,
        [token, clientId, admin.id, createdAt],
      );
    }
    for (const [account, email, invalidAt] of [
      ["vrt-org-equipped-account-1", VRT_ORG_ADMIN_EMAIL, null],
      [
        "vrt-org-equipped-account-2",
        VRT_ORG_EQUIPPED_DEAD_CALENDAR_EMAIL,
        "2026-04-20T03:00:00.000Z",
      ],
    ] as const) {
      await client.query(
        `INSERT INTO person_calendar_connections
           (person_id, provider, external_account_id, account_email, access_token, invalid_at)
         VALUES ($1, 'google_calendar', $2, $3, 'vrt-opaque', $4)`,
        [admin.person_id, account, email, invalidAt],
      );
    }
    for (const [provider, label, invalidAt] of [
      ["google_drive", VRT_ORG_EQUIPPED_DEAD_SOURCE_LABEL, "2026-04-20T03:00:00.000Z"],
      ["notion", VRT_ORG_EQUIPPED_SOURCE_LABEL, null],
    ] as const) {
      await client.query(
        `INSERT INTO organization_source_connections
           (organization_id, provider, access_token, account_label, invalid_at)
         VALUES ($1, $2, 'vrt-opaque', $3, $4)`,
        [admin.organization_id, provider, label, invalidAt],
      );
    }
    await client.query(
      `INSERT INTO push_subscriptions
         (person_id, endpoint, p256dh, auth, user_agent, last_used_at, created_at)
       VALUES ($1, 'https://push.example.invalid/vrt-org-equipped', 'vrt-opaque', 'vrt-opaque', $2,
               '2026-03-12T03:00:00.000Z', '2026-02-10T03:00:00.000Z')`,
      [
        admin.person_id,
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36",
      ],
    );
    await client.query(
      `INSERT INTO legal_acceptances
         (provenance, occurred_at, person_token, realm, document_kind, document_version, document_url, entrance)
       VALUES ('provided', $2::timestamptz - interval '20 days', $1, 'staff', 'terms', $3, $4, 'invite'),
              ('provided', $2::timestamptz - interval '20 days', $1, 'staff', 'privacy', $3, $5, 'invite')`,
      [
        admin.subject_token,
        vrtDayAnchor().toISOString(),
        VRT_LEGAL_VERSION,
        VRT_LEGAL_TERMS_URL,
        VRT_LEGAL_PRIVACY_URL,
      ],
    );
  });
}

export async function seedVrtSearchWorld(): Promise<void> {
  process.env.DATABASE_URL = E2E_DATABASE_URL;
  const db = getDb();
  const anchor = vrtDayAnchor();
  const org3 = await withDb(
    async (client) =>
      (
        await client.query<{ id: string }>(
          // Explicit opt-out: TOTP-less staff sessions.
          "INSERT INTO organizations (name, require_staff_two_factor) " +
            "VALUES ('VRT Search', false) RETURNING id",
        )
      ).rows[0]?.id as string,
  );
  const context = { organizationId: org3 };

  const seeker = await seedCandidateIdentity(
    org3,
    VRT_SEARCH_CANDIDATE_NAME,
    VRT_SEARCH_CANDIDATE_EMAIL,
    VRT_SEARCH_SEEKER_ID,
  );
  // Onboarded (the shell would otherwise bounce /search to the first-run
  // flow); the instant prints nowhere in this chapter's shots.
  await withDb((client) =>
    client.query(
      "UPDATE persons SET onboarded_at = $2::timestamptz - interval '30 days' WHERE id = $1",
      [seeker.id, anchor.toISOString()],
    ),
  );
  // Saved conditions form the /search default frame (the search.spec posture:
  // conditions UI is covered elsewhere). JP-13 + JPY 6M matches the four
  // jobs below plus one each from the staff and find chapters.
  //
  // The intent: `open_to_move`, written raw with its derived
  // `openToWork` (the pair `applyDerivedOpenToWork` keeps in agreement on
  // every product write) so no save reaction fires. Without an outward
  // intent the candidate report is PAUSED and `/reports` renders only the
  // recovery sentence — no market section, so the EE market-rate card this
  // persona exists to carry would never draw. None of her shot routes
  // (/search, /search/:id, the two rooms, /decisions?tab=fact) prints the
  // intent, the org1 room band's rows carry no intent field, and the match
  // round gates only `not_looking`, so nothing else she is shot in moves.
  await withDb((client) =>
    client.query("UPDATE persons SET resume = resume || $2::jsonb WHERE id = $1", [
      seeker.id,
      JSON.stringify({
        desiredLocations: ["JP-13"],
        desiredSalaries: [{ currency: "JPY", min: VRT_SEARCH_SEEKER_FLOOR_JPY, unit: "YEAR" }],
        mobility: "open_to_move",
        openToWork: true,
      }),
    ]),
  );
  const sender = await withDb(async (client) => {
    const row = (
      await client.query<{ id: string; subject_token: string }>(
        `INSERT INTO persons (name, email, resume)
         VALUES ('Ichiro Ito', 'vrt-srch-staff@example.com', $1) RETURNING id, subject_token`,
        [RESUME("Ichiro Ito")],
      )
    ).rows[0];
    if (row === undefined) throw new Error("search-world sender seed failed");
    return { id: row.id, subjectToken: row.subject_token };
  });

  // --- jobs: anchored publish backdates give the browse list its fixed
  // newest-first order (front 3d → detail 5d → scout 8d → data 12d).
  for (const [id, title, posting, days] of [
    [VRT_SRCH_JOB_DETAIL_ID, "Backend Engineer", SRCH_DETAIL_POSTING, 5],
    [
      VRT_SRCH_JOB_CONVERSATION_ID,
      "SRE",
      srchPosting({
        title: "SRE",
        description: "Start a reliability team and establish an on-call rotation.",
        min: 7_000_000,
        max: 11_000_000,
      }),
      8,
    ],
    [
      VRT_SRCH_JOB_DATA_ID,
      "Data Engineer",
      srchPosting({
        title: "Data Engineer",
        description: "Build pipelines for our analytics platform.",
        min: 6_500_000,
        max: 10_000_000,
      }),
      12,
    ],
    [
      VRT_SRCH_JOB_FRONT_ID,
      "Frontend Engineer",
      srchPosting({
        title: "Frontend Engineer",
        description: "Design and build the candidate interface.",
        min: 6_000_000,
        max: 9_500_000,
      }),
      3,
    ],
  ] as const) {
    await withDb((client) =>
      client.query(
        `INSERT INTO jobs (id, organization_id, title, posting, published_at)
         VALUES ($1, $2, $3, $4, $5::timestamptz - make_interval(days => $6))`,
        [id, org3, title, posting, anchor.toISOString(), days],
      ),
    );
    await withDb((client) =>
      client.query(
        `INSERT INTO job_versions (organization_id, job_id, version, posting) VALUES ($1, $2, 1, $3)`,
        [org3, id, posting],
      ),
    );
  }

  // Owner-private saved reading material.
  await withDb((client) =>
    client.query(
      `INSERT INTO candidate_job_assessments (organization_id, job_id, person_id, payload, input_digest, generated_at)
     VALUES ($1, $2, $3, $4, 'vrt-saved-summary', $5)`,
      [
        org3,
        VRT_SRCH_JOB_DETAIL_ID,
        seeker.id,
        JSON.stringify({
          gaps: [],
        }),
        anchor.toISOString(),
      ],
    ),
  );

  // /search/:jobId renders About the company from the canonical organization profile.
  await withDb((client) =>
    client.query(`INSERT INTO organization_profiles (organization_id, profile) VALUES ($1, $2)`, [
      org3,
      JSON.stringify({
        schemaVersion: COMPANY_PROFILE_VERSION,
        // The shared Markdown renderer supports `### ` headings only —
        // anything else stays literal on the posting's About the company section.
        intro:
          "### About us\n\nWe build search and matching systems. Candidates and hiring teams use their own agents to arrange interviews.",
        facts: [{ label: "Founded", value: "2023" }],
        links: [{ label: "Company website", url: "https://example.com/vrt-search" }],
      }),
    ]),
  );

  // --- interests: two saved records feed the tab count (the browse shot shows
  // nothing else of them). FIXED `occurredAt` — the lens rows print the
  // absolute date inline.
  await recordInterest(db, context, {
    actorToken: seeker.subjectToken,
    direction: "person_to_job",
    kind: "saved",
    personToken: seeker.subjectToken,
    jobId: VRT_SRCH_JOB_DATA_ID,
    occurredAt: new Date("2026-01-20T10:00:00+09:00"),
  });
  await recordInterest(db, context, {
    actorToken: seeker.subjectToken,
    direction: "person_to_job",
    kind: "saved",
    personToken: seeker.subjectToken,
    jobId: VRT_SRCH_JOB_FRONT_ID,
    occurredAt: new Date("2026-01-21T10:00:00+09:00"),
  });

  // --- the scout room: raw rows with a fixed thread id and FIXED message
  // instants (the messaging chokes expose neither, and bubble metadata prints
  // the absolute datetime — the staff inbox/thread posture). The thread's own
  // created_at anchors the arrival sys row ABOVE the first bubble.
  await withDb((client) =>
    client.query(
      `INSERT INTO threads (id, organization_id, subject_kind, subject_ref, created_at)
       VALUES ($1, $2, 'job', $3, '2026-01-13T09:00:00+09:00')`,
      [VRT_SRCH_THREAD_ID, org3, VRT_SRCH_JOB_CONVERSATION_ID],
    ),
  );
  await withDb((client) =>
    client.query(
      `INSERT INTO thread_topics (organization_id, thread_id, kind, ref, opened_at)
       SELECT organization_id, id, 'job', subject_ref, created_at FROM threads WHERE id = $1`,
      [VRT_SRCH_THREAD_ID],
    ),
  );
  await withDb((client) =>
    client.query(
      `INSERT INTO thread_participants (organization_id, thread_id, person_id, role)
       VALUES ($1, $2, $3, 'candidate'), ($1, $2, $4, 'employer')`,
      [org3, VRT_SRCH_THREAD_ID, seeker.id, sender.id],
    ),
  );
  // Bubble script (ascending): other party → my agent (single, unfolded) →
  // me → their agent (single, unfolded) → other party → two agents (folded).
  const roomMessages: Array<[senderId: string, origin: string, body: string, at: string]> = [
    [
      sender.id,
      "human",
      "I read your profile for our SRE opening. We would like you to establish a reliability team.",
      "2026-01-13T09:05:00+09:00",
    ],
    [
      seeker.id,
      "agent",
      "You received an invitation. I am summarizing the job to help you decide.",
      "2026-01-13T11:00:00+09:00",
    ],
    [
      seeker.id,
      "human",
      "Thanks for reaching out. Why are you hiring now?",
      "2026-01-13T12:10:00+09:00",
    ],
    [
      sender.id,
      "agent",
      "Our immediate priorities are improving observability and organizing on-call coverage.",
      "2026-01-14T09:00:00+09:00",
    ],
    [
      sender.id,
      "human",
      "That is right. Would you like to start with an informal chat?",
      "2026-01-14T10:00:00+09:00",
    ],
    [sender.id, "agent", "I will suggest three interview times.", "2026-01-15T09:00:00+09:00"],
    [seeker.id, "agent", "Tuesday and Thursday afternoons work.", "2026-01-15T09:10:00+09:00"],
  ];
  for (const [senderId, origin, body, at] of roomMessages) {
    await withDb((client) =>
      client.query(
        `INSERT INTO messages (organization_id, thread_id, sender_person_id, origin, body, created_at)
         VALUES ($1, $2, $3, $4, $5, $6::timestamptz)`,
        [org3, VRT_SRCH_THREAD_ID, senderId, origin, body, at],
      ),
    );
  }
  // The employer side's own capture fact: the sender's job→person interest,
  // fixed at the pitch instant. No person-side verb exists, so the room stays
  // untriaged (no decided line, the history ring + composer). The
  // pair-formation premise (ADR-0143) requires the engine to have proposed
  // the pair first, so stamp one exposure row (renders nowhere) before it.
  await recordImpressions(db, context, [
    {
      viewerToken: sender.subjectToken,
      itemKind: "person",
      itemRef: seeker.subjectToken,
      surface: "web:candidate-match",
      rank: 0,
      setHash: "vrt-search-conversation",
      rankerVersion: "seed",
      provenance: "observed",
      occurredAt: new Date("2026-01-13T09:00:00+09:00"),
      context: { jobId: VRT_SRCH_JOB_CONVERSATION_ID },
    },
  ]);
  await recordInterest(db, context, {
    actorToken: sender.subjectToken,
    direction: "job_to_person",
    kind: "offered",
    personToken: seeker.subjectToken,
    jobId: VRT_SRCH_JOB_CONVERSATION_ID,
    occurredAt: new Date("2026-01-13T09:05:00+09:00"),
  });
  // The same proposal's terms row: terms independent of any job
  // posting awaiting the seeker's answer — ONE proposal-born agreement record
  // by the sender at the SAME instant as the job row (one proposal shares one
  // instant, `proposeJobs`), so the seeker's one proposal item carries the
  // terms row, the proposed job stands as the seeker's match card outside
  // the round (the decisions and home shots), and the chat reads
  // the proposal as ONE “The other party proposed a topic” row with its ring to Decisions
  // (the offer above lands after the thread's fixed birth).
  await withDb((client) =>
    client.query(
      `INSERT INTO agreements (organization_id, person_id, thread_id, origin, recorded_by_person_id, recorded_at)
       VALUES ($1, $2, NULL, 'proposal', $3, '2026-01-13T09:05:00+09:00')`,
      [org3, seeker.id, sender.id],
    ),
  );
  // The seeker's open request for another job (D-065), asked from
  // the chat AFTER that proposal: the conversation page's rail shows the
  // chip “Proposal requested, {date}” in place of the hand, and the record
  // its one line. FIXED instant (the chip prints the date).
  await withDb((client) =>
    client.query(
      `INSERT INTO proposal_requests (organization_id, person_id, thread_id, requested_at, created_at)
       VALUES ($1, $2, $3, '2026-01-13T09:10:00+09:00', '2026-01-13T09:10:00+09:00')`,
      [org3, seeker.id, VRT_SRCH_THREAD_ID],
    ),
  );

  // --- the agreed-terms room (ADR-0229): a SECOND company's chat
  // with the seeker (one chat per pair — org3's chat is the scout room above)
  // whose topic moved from a job to the agreement the seeker answered
  // “Proceed with this agreement” on: the topic row says the agreed terms with the job
  // under “History”, the record shows history's one sentence, and the rail
  // repeats it under its own heading with no posting to show. FIXED instants
  // (the rail's date and the bubble metadata print absolute dates). Nothing
  // of the terms is written.
  const orgAgreed = await withDb(
    async (client) =>
      (
        await client.query<{ id: string }>(
          "INSERT INTO organizations (name, require_staff_two_factor) " +
            "VALUES ('VRT Agreement', false) RETURNING id",
        )
      ).rows[0]?.id as string,
  );
  // The EXISTING search-world sender takes the second company's employer seat
  // (a new person would move /report's organization-wide person counts); the
  // candidate room never renders the individual, only the company.
  const agreedSender = { id: sender.id };
  await withDb((client) =>
    client.query(
      `INSERT INTO org_memberships (organization_id, person_id, role, onboarded_at)
       VALUES ($1, $2, 'member', now())`,
      [orgAgreed, agreedSender.id],
    ),
  );
  await withDb((client) =>
    client.query(
      // Unpublished on purpose: the candidate market report counts published
      // postings, and the chat needs only the job's title (the birth topic
      // under “History”), never its listing.
      `INSERT INTO jobs (id, organization_id, title, posting, published_at)
       VALUES ($1, $2, 'Platform Engineer', $3, NULL)`,
      [
        VRT_SRCH_AGREED_JOB_ID,
        orgAgreed,
        JSON.stringify({
          schemaVersion: JOB_POSTING_VERSION,
          title: "Platform Engineer",
          description: "Design and operate our development platform.",
          hiringOrganization: { name: "VRT Agreement" },
        }),
      ],
    ),
  );
  await withDb((client) =>
    client.query(
      `INSERT INTO threads (id, organization_id, subject_kind, subject_ref, created_at)
       VALUES ($1, $2, 'job', $3, '2026-01-16T09:00:00+09:00')`,
      [VRT_SRCH_AGREED_THREAD_ID, orgAgreed, VRT_SRCH_AGREED_JOB_ID],
    ),
  );
  await withDb((client) =>
    client.query(
      `INSERT INTO thread_topics (organization_id, thread_id, kind, ref, opened_at)
       SELECT organization_id, id, 'job', subject_ref, created_at FROM threads WHERE id = $1`,
      [VRT_SRCH_AGREED_THREAD_ID],
    ),
  );
  await withDb((client) =>
    client.query(
      `INSERT INTO thread_participants (organization_id, thread_id, person_id, role)
       VALUES ($1, $2, $3, 'candidate'), ($1, $2, $4, 'employer')`,
      [orgAgreed, VRT_SRCH_AGREED_THREAD_ID, seeker.id, agreedSender.id],
    ),
  );
  await withDb((client) =>
    client.query(
      `INSERT INTO messages (organization_id, thread_id, sender_person_id, origin, body, created_at)
       VALUES ($1, $2, $3, 'human', 'I am reaching out about our platform role. We can discuss terms beyond the posting.', '2026-01-16T09:05:00+09:00'),
              ($1, $2, $4, 'human', 'Thanks. That works for me.', '2026-01-16T09:30:00+09:00'),
              ($1, $2, $3, 'human', 'I will record our agreement. Could you also share your languages and proficiency levels?', '2026-01-17T10:00:00+09:00')`,
      [orgAgreed, VRT_SRCH_AGREED_THREAD_ID, agreedSender.id, seeker.id],
    ),
  );
  // matchwire's standing draft of the seeker's reply (D-096): the
  // company's words are the chat's newest, so the room's reply box opens
  // holding this text with its one pill reading “✦ Refine” (D-121) — the
  // draft-filled box's baseline. The other room ends on the seeker's side and
  // keeps the empty box under the disabled “✦ Refine”.
  await withDb((client) =>
    client.query(
      `INSERT INTO conversation_reply_drafts (thread_id, person_id, message_id, body, generated_at)
       SELECT $1, $2, id, $3, '2026-01-17T10:01:00+09:00'::timestamptz
         FROM messages WHERE thread_id = $1 ORDER BY created_at DESC, id DESC LIMIT 1`,
      [
        VRT_SRCH_AGREED_THREAD_ID,
        seeker.id,
        "Thanks for recording that. Could you tell me more about next steps?",
      ],
    ),
  );
  // The same newest message asks for a fact of a section the seeker's profile
  // leaves empty: the seeker has not replied, so their queue stands
  // ONE fact card wearing the asking company's name — the asked-fact card's
  // baseline. The message's instant is fixed, and the card's arrival line
  // prints it without its year only while the viewer is in that year — a
  // registered clock render, masked on the shot.
  await withDb((client) =>
    client.query(
      `INSERT INTO conversation_asked_facts (thread_id, person_id, message_id, section_id, recorded_at)
       SELECT $1, $2, id, 'languages', '2026-01-17T10:01:00+09:00'::timestamptz
         FROM messages WHERE thread_id = $1 ORDER BY created_at DESC, id DESC LIMIT 1`,
      [VRT_SRCH_AGREED_THREAD_ID, seeker.id],
    ),
  );
  const agreedRecordId = await withDb(
    async (client) =>
      (
        await client.query<{ id: string }>(
          `INSERT INTO agreements
             (organization_id, person_id, thread_id, origin, recorded_by_person_id, recorded_at, answer, answered_at)
           VALUES ($1, $2, $3, 'chat', $4, '2026-01-17T10:05:00+09:00', 'proceed', '2026-01-17T15:00:00+09:00')
           RETURNING id`,
          [orgAgreed, seeker.id, VRT_SRCH_AGREED_THREAD_ID, agreedSender.id],
        )
      ).rows[0]?.id as string,
  );
  await withDb((client) =>
    client.query(
      `INSERT INTO thread_topics (organization_id, thread_id, kind, ref, opened_at)
       VALUES ($1, $2, 'agreement', $3, '2026-01-17T15:00:00+09:00')`,
      [orgAgreed, VRT_SRCH_AGREED_THREAD_ID, agreedRecordId],
    ),
  );
  await withDb((client) =>
    client.query(`UPDATE threads SET subject_kind = 'agreement', subject_ref = $2 WHERE id = $1`, [
      VRT_SRCH_AGREED_THREAD_ID,
      agreedRecordId,
    ]),
  );
  // The seat the agreement opened and its completed interview: one
  // confirmed slot whose FIXED window closed, the person's continue/withdraw
  // still unrecorded — so the room's rail rings the continue decision. The
  // ring draws no clock; the seeker's other faces (/search, the job, the
  // scout room) hang off jobs, and this seat names none.
  const agreedSeatId = await withDb(
    async (client) =>
      (
        await client.query<{ id: string }>(
          `INSERT INTO requisitions (organization_id, agreement_id) VALUES ($1, $2) RETURNING id`,
          [orgAgreed, agreedRecordId],
        )
      ).rows[0]?.id as string,
  );
  const agreedCandidacyId = await withDb(
    async (client) =>
      (
        await client.query<{ id: string }>(
          `INSERT INTO candidacies
             (organization_id, requisition_id, person_id, state, applied_at, state_changed_at)
           VALUES ($1, $2, $3, 'applied', '2026-01-18T10:00:00+09:00', '2026-01-18T10:00:00+09:00')
           RETURNING id`,
          [orgAgreed, agreedSeatId, seeker.id],
        )
      ).rows[0]?.id as string,
  );
  await withDb((client) =>
    client.query(
      `INSERT INTO interview_slots
         (organization_id, candidacy_id, starts_at, ends_at, status, candidate_response, responded_at, confirmed_at, created_at)
       VALUES ($1, $2, '2026-02-05T14:00:00+09:00', '2026-02-05T15:00:00+09:00', 'confirmed', 'accepted',
               '2026-01-19T09:00:00+09:00', '2026-01-19T10:00:00+09:00', '2026-01-18T10:00:00+09:00')`,
      [orgAgreed, agreedCandidacyId],
    ),
  );
}

// Isolate the employer search fixtures from the existing staff scenes. Use fixed dates
// for pool membership and timelines. Anchor relative publication labels to the run day.

export const VRT_FIND_STAFF_EMAIL = "vrt-find-staff@example.com";
const VRT_FIND_STAFF_NAME = "Taro Ito";

/**
 * The org-chapter viewer: the staff world's existing colleague Saburo
 * holding the admin seat (see seedVrtWorld). Global setup signs him in while
 * org1 is still the sole organization and persists the session here.
 */
export const VRT_ORG_ADMIN_EMAIL = "vrt-requester@example.com";
export const VRT_ORG_ADMIN_NAME = "Saburo Sato";
export const VRT_ORG_ADMIN_STORAGE_STATE = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  ".auth",
  "vrt-org-admin.json",
);

/** Fixed page ids — the URLs are stable across runs by construction. */
export const VRT_FIND_JOB_ID = "00000000-0000-4000-8000-000000000801";
/**
 * The stopped-recruitment faces of the anonymous page (D-084): two
 * more find-world jobs, both permitted (indexable, version 1) and both taken
 * off the market (`published_at` NULL) so no market list or staff picker
 * moves — one with a closed seat (the 410 face), one with no seat at all
 * (the paused face: permitted but off the market).
 */
export const VRT_FIND_JOB_CLOSED_ID = "00000000-0000-4000-8000-000000000802";
export const VRT_FIND_JOB_PAUSED_ID = "00000000-0000-4000-8000-000000000803";
export const VRT_FIND_PERSON_MAIN_ID = "00000000-0000-4000-8000-000000000811";
export const VRT_FIND_POOL_ID = "00000000-0000-4000-8000-000000000821";
export const VRT_FIND_CANDIDACY_ID = "00000000-0000-4000-8000-000000000831";

/** The captured find-world staff session (global-setup.vrt.ts writes it). */
export const VRT_FIND_STORAGE_STATE = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  ".auth",
  "vrt-find-staff.json",
);

/** The find job: condition axes present so the room's comparison table renders verdicts. */
const FIND_POSTING = JSON.stringify({
  schemaVersion: JOB_POSTING_VERSION,
  title: "Platform Engineer",
  description: "Design and operate search and matching infrastructure.",
  // Externally ready: the find world's job carries the granted
  // internet listing, so its brief is the published face.
  hiringOrganization: {
    name: "VRT Discovery",
    address: "5F Discovery Building, 1-1-1 Roppongi, Minato, Tokyo",
  },
  contact: { email: "careers@vrt-find.example" },
  employmentType: "FULL_TIME",
  jobLocation: "JP-13",
  remote: "hybrid",
  baseSalary: { currency: "JPY", min: 6_000_000, max: 10_000_000, unit: "YEAR" },
  laborConditions: { placeOfWork: "5F Discovery Building, 1-1-1 Roppongi, Minato, Tokyo" },
});

interface FindPerson {
  id: string;
  name: string;
  summary: string;
  /** A bare name, or a name with the candidate's chosen mw7 level (the room's skill chip names its tier, D-140). */
  skills: (string | { name: string; proficiency: { scale: "mw7"; level: number } })[];
  /**
   * The one work entry that keeps the persona inside matching (the material
   * gate is work-or-education only) — so the employer faces
   * that shoot these six (candidate detail, pool detail, job brief / panel /
   * pipeline, decisions advance) keep reading "proposable".
   */
  work: { name: string; position: string };
  /** Days before the anchor for updated_at. */
  updatedDaysAgo: number;
  openToWork?: boolean;
  mobility?: string;
  /** The side-job axis (`"open"` / `"not_open"`): the intent sentence's second clause on the employer faces. */
  sideJobDesire?: string;
  desiredLocations?: string[];
  /** The JPY desired-salary row (annual), seeded as the one `desiredSalaries` entry. */
  desiredSalaryJpy?: { min: number; max: number };
  desiredEmploymentTypes?: string[];
}

/** Candidates for the find chapter, with fixed IDs, names and facets. */
const FIND_PERSONS: FindPerson[] = [
  {
    id: VRT_FIND_PERSON_MAIN_ID,
    name: "Kazuha Tanaka",
    summary: "Seven years in search and matching. I explain design decisions clearly.",
    skills: [
      { name: "TypeScript", proficiency: { scale: "mw7", level: 6 } },
      "PostgreSQL",
      "Search infrastructure",
    ],
    work: { name: "Search Labs", position: "Search Engineer" },
    updatedDaysAgo: 1,
    openToWork: true,
    mobility: "actively_looking",
    // The second clause of the intent sentence “Actively seeking a new job / no interest in side work”:
    // the pool detail's chip and the candidate room's intent row read it.
    sideJobDesire: "not_open",
    desiredLocations: ["JP-13"],
    desiredSalaryJpy: { min: 7_000_000, max: 9_500_000 },
    // Matches FIND_POSTING's declared FULL_TIME so the room's 5th row reads
    // match and the seed's reading stays undemoted.
    desiredEmploymentTypes: ["FULL_TIME"],
  },
  {
    id: "00000000-0000-4000-8000-000000000812",
    name: "Jiro Tanaka",
    summary: "As an SRE I established observability and on-call coverage.",
    skills: ["Go", "Kubernetes"],
    work: { name: "Observability Inc.", position: "SRE" },
    updatedDaysAgo: 2,
  },
  {
    id: "00000000-0000-4000-8000-000000000813",
    name: "Mina Tanaka",
    summary: "I design and build frontend applications and maintain design systems.",
    skills: ["TypeScript", "React"],
    work: { name: "Interface Inc.", position: "Frontend Engineer" },
    updatedDaysAgo: 3,
    openToWork: true,
    mobility: "open_to_move",
    desiredLocations: ["JP-27"],
  },
  {
    id: "00000000-0000-4000-8000-000000000814",
    name: "Shikai Tanaka",
    summary: "Ten years in enterprise sales with customer success experience in hiring.",
    skills: ["Enterprise sales"],
    work: { name: "Sales Support Inc.", position: "Enterprise sales" },
    updatedDaysAgo: 4,
  },
  {
    id: "00000000-0000-4000-8000-000000000815",
    name: "Satsuki Tanaka",
    summary: "I build and operate data platforms and improve pipeline reliability.",
    skills: ["TypeScript", "BigQuery"],
    work: { name: "Data Platforms Inc.", position: "Data Engineer" },
    updatedDaysAgo: 5,
    openToWork: true,
    mobility: "actively_looking",
    desiredSalaryJpy: { min: 8_000_000, max: 12_000_000 },
  },
  {
    id: "00000000-0000-4000-8000-000000000816",
    name: "Mutsumi Tanaka",
    summary: "I build reliable payment backends.",
    skills: ["PostgreSQL"],
    work: { name: "Payments Inc.", position: "Backend Engineer" },
    updatedDaysAgo: 6,
  },
];

export async function seedVrtFindWorld(): Promise<void> {
  process.env.DATABASE_URL = E2E_DATABASE_URL;
  const anchor = vrtDayAnchor();
  const org4 = await withDb(
    async (client) =>
      (
        await client.query<{ id: string }>(
          // Explicit opt-out: TOTP-less staff sessions.
          "INSERT INTO organizations (name, require_staff_two_factor) " +
            "VALUES ('VRT Discovery', false) RETURNING id",
        )
      ).rows[0]?.id as string,
  );

  // --- staff: person + membership + DIRECT staff auth rows ------------------
  await withDb(async (client) => {
    const person = (
      await client.query<{ id: string }>(
        `INSERT INTO persons (name, email, resume, updated_at)
         VALUES ($1, $2, $3, $4::timestamptz - interval '30 days') RETURNING id`,
        [
          VRT_FIND_STAFF_NAME,
          VRT_FIND_STAFF_EMAIL,
          RESUME(VRT_FIND_STAFF_NAME),
          anchor.toISOString(),
        ],
      )
    ).rows[0];
    if (person === undefined) throw new Error("find staff seed failed");
    await client.query(
      `INSERT INTO org_memberships (organization_id, person_id, role, onboarded_at) VALUES ($1, $2, 'member', now())`,
      [org4, person.id],
    );
    const user = (
      await client.query<{ id: string }>(
        `INSERT INTO staff_auth_users (organization_id, person_id, name, email, email_verified)
         VALUES ($1, $2, $3, $4, true) RETURNING id`,
        [org4, person.id, VRT_FIND_STAFF_NAME, VRT_FIND_STAFF_EMAIL],
      )
    ).rows[0];
    await client.query(
      `INSERT INTO staff_auth_accounts (user_id, account_id, provider_id, password)
       VALUES ($1, $2, 'credential', $3)`,
      [user?.id, user?.id, E2E_STAFF_PASSWORD_HASH],
    );
  });

  // --- the find world's candidates (fixed ids, anchored updated_at) ----------
  for (const person of FIND_PERSONS) {
    const resume = {
      schemaVersion: CANDIDATE_PROFILE_VERSION,
      basics: { name: person.name, summary: person.summary },
      skills: person.skills.map((skill) =>
        typeof skill === "string"
          ? { name: skill, provenance: "provided" }
          : { ...skill, provenance: "provided" },
      ),
      work: [{ ...person.work, startDate: "2019-04", current: true, provenance: "provided" }],
      ...(person.openToWork !== undefined && { openToWork: person.openToWork }),
      ...(person.mobility !== undefined && { mobility: person.mobility }),
      ...(person.sideJobDesire !== undefined && { sideJobDesire: person.sideJobDesire }),
      ...(person.desiredLocations !== undefined && {
        desiredLocations: person.desiredLocations,
      }),
      ...(person.desiredSalaryJpy !== undefined && {
        desiredSalaries: [{ currency: "JPY", ...person.desiredSalaryJpy, unit: "YEAR" }],
      }),
      ...(person.desiredEmploymentTypes !== undefined && {
        desiredEmploymentTypes: person.desiredEmploymentTypes,
      }),
    };
    await withDb((client) =>
      client.query(
        `INSERT INTO persons (id, name, resume, updated_at)
         VALUES ($1, $2, $3, $4::timestamptz - make_interval(days => $5))`,
        [
          person.id,
          person.name,
          JSON.stringify(resume),
          anchor.toISOString(),
          person.updatedDaysAgo,
        ],
      ),
    );
  }

  // --- the job: posting axes + the brief's private notes -------------------
  await withDb((client) =>
    client.query(
      `INSERT INTO jobs (id, organization_id, title, posting, published_at)
       VALUES ($1, $2, 'Platform Engineer', $3, $4::timestamptz - interval '7 days')`,
      [VRT_FIND_JOB_ID, org4, FIND_POSTING, anchor.toISOString()],
    ),
  );
  await withDb((client) =>
    client.query(
      `INSERT INTO job_versions (organization_id, job_id, version, posting) VALUES ($1, $2, 1, $3)`,
      [org4, VRT_FIND_JOB_ID, FIND_POSTING],
    ),
  );

  // The internet listing: permission granted through the ui arm,
  // the way the brief's “Publish online” leaves it. The deadline is
  // ten years past the seed instant — its absolute rendering moves daily, so
  // the shot masks it (vrt-clock-registry); the original listing date is a
  // fixed past instant and renders still.
  await withDb((client) =>
    client.query(
      `INSERT INTO job_external_publications
         (job_id, organization_id, mode, version, policy_version, original_published_at,
          first_published_at, content_updated_at, valid_through, stop_reason)
       VALUES ($1, $2, 'indexable', 1, 1, '2026-09-01T00:00:00+09:00'::timestamptz,
               NULL, NULL, now() + interval '10 years', NULL)`,
      [VRT_FIND_JOB_ID, org4],
    ),
  );
  await withDb((client) =>
    client.query(
      `INSERT INTO job_external_publication_changes
         (job_id, organization_id, version, posting_version, policy_version, operation,
          subject_token, actor_kind, credential_id, client_id)
       SELECT $1, $2, 1, 1, 1, 'grant', p.subject_token, 'ui', NULL, NULL
       FROM persons p WHERE p.email = $3`,
      [VRT_FIND_JOB_ID, org4, VRT_FIND_STAFF_EMAIL],
    ),
  );
  // The stopped-recruitment faces: the same externally ready
  // posting, permitted and off the market; the closed one also carries a
  // closed seat. Neither is market-visible, so `/search` and the pickers
  // shoot unchanged.
  for (const [id, seat] of [
    [VRT_FIND_JOB_CLOSED_ID, "closed"],
    [VRT_FIND_JOB_PAUSED_ID, null],
  ] as const) {
    await withDb((client) =>
      client.query(
        `INSERT INTO jobs (id, organization_id, title, posting, published_at)
         VALUES ($1, $2, 'Platform Engineer', $3, NULL)`,
        [id, org4, FIND_POSTING],
      ),
    );
    await withDb((client) =>
      client.query(
        `INSERT INTO job_versions (organization_id, job_id, version, posting) VALUES ($1, $2, 1, $3)`,
        [org4, id, FIND_POSTING],
      ),
    );
    await withDb((client) =>
      client.query(
        `INSERT INTO job_external_publications
           (job_id, organization_id, mode, version, policy_version, original_published_at, valid_through)
         VALUES ($1, $2, 'indexable', 1, 1, '2026-09-01T00:00:00+09:00'::timestamptz, now() + interval '10 years')`,
        [id, org4],
      ),
    );
    if (seat !== null) {
      await withDb((client) =>
        client.query(
          `INSERT INTO requisitions (organization_id, job_id, state) VALUES ($1, $2, $3)`,
          [org4, id, seat],
        ),
      );
    }
  }
  // The private notes the agent instructions tab prefills (`tell-field-*`).
  await withDb((client) =>
    client.query(
      `INSERT INTO job_briefs (organization_id, job_id, meet_criteria, decline_criteria, salary_latitude, talking_points)
       VALUES ($1, $2, 'Meet people who can discuss practical experience designing infrastructure.', 'Pass on applicants without operational experience.',
               'Offer up to JPY 14 million for someone ready to start immediately.', 'Discuss our plans to rebuild search infrastructure.')`,
      [org4, VRT_FIND_JOB_ID],
    ),
  );
  // The criteria derived from that brief and the main person's stored fit
  // report against them (`vrt-fit-seed.ts`): the candidate room and the
  // job-room panel draw the ready criteria list for this one pair. Written
  // through the owning modules, which parse the payloads. The report's one
  // fixed instant, which the basis line prints with the year — no `now` reaches it, so
  // `vrt-clock-registry` is unchanged.
  {
    const generatedAt = new Date(VRT_FIND_FIT_GENERATED_AT);
    await upsertJobBriefCriteria(
      getDb(),
      { organizationId: org4 },
      {
        jobId: VRT_FIND_JOB_ID,
        briefVersion: VRT_FIND_FIT_BRIEF_VERSION,
        payload: VRT_FIND_CRITERIA_PAYLOAD,
        inputDigest: "vrt-find-criteria",
        modelId: "seed",
      },
    );
    await upsertJobFitReport(
      getDb(),
      { organizationId: org4 },
      {
        jobId: VRT_FIND_JOB_ID,
        personId: VRT_FIND_PERSON_MAIN_ID,
        payload: VRT_FIND_FIT_PAYLOAD,
        inputDigest: "vrt-find-fit",
        modelId: "seed",
        generatedAt,
      },
    );
  }
  // The find job's registered conditions: three fixed rows the
  // candidate room's comparison table and the job-room panel draw under the five axes —
  // one live `auto` rule no seeded person satisfies (Kazuha JP-13 and Mina
  // JP-27 read not applicable, the unregistered read unknown), one `auto` rule every
  // person leaves unknown, one excluded row. No rule fires `true` for anyone,
  // so the engine's serve, the pools, and the room's people list are
  // unchanged; no dates, so `vrt-clock-registry` is unchanged.
  await withDb((client) =>
    client.query(
      `INSERT INTO job_conditions
         (id, organization_id, job_id, text, position, classification, enabled, rule)
       VALUES ('00000000-0000-4000-9000-000000000913', $1, $2, 'Can work in Hokkaido', 0, 'auto',
               true,
               '{"when":[{"field":"location","anyOf":["JP-01"]}]}'::jsonb),
              ('00000000-0000-4000-9000-000000000914', $1, $2, 'Requires some time in the office', 1, 'auto',
               true,
               '{"when":[{"field":"remote","anyOf":["full"]}]}'::jsonb),
              ('00000000-0000-4000-9000-000000000915', $1, $2, 'At least three years of professional Go experience', 2,
               'unsupported', true, NULL)`,
      [org4, VRT_FIND_JOB_ID],
    ),
  );

  // --- candidacies: one in-flight room + the ended lens's three terminals ---
  // FIXED instants throughout: the candidacy room's timeline prints absolute
  // datetimes and the ended rows print the ended date — day-roll-proof only
  // as fixed seeds (the inbox/thread posture).
  const requisitionId = await withDb(
    async (client) =>
      (
        await client.query<{ id: string }>(
          `INSERT INTO requisitions (organization_id, job_id) VALUES ($1, $2) RETURNING id`,
          [org4, VRT_FIND_JOB_ID],
        )
      ).rows[0]?.id as string,
  );
  const candidacies: Array<
    [id: string, personId: string, state: string, applied: string, changed: string]
  > = [
    [
      VRT_FIND_CANDIDACY_ID,
      "00000000-0000-4000-8000-000000000816",
      "interviewing",
      "2026-01-09T10:00:00+09:00",
      "2026-01-19T10:00:00+09:00",
    ],
    // Newest-ended first on the lens: hire → withdrawal → pass.
    [
      "00000000-0000-4000-8000-000000000832",
      "00000000-0000-4000-8000-000000000813",
      "converted",
      "2026-01-05T10:00:00+09:00",
      "2026-02-12T10:00:00+09:00",
    ],
    [
      "00000000-0000-4000-8000-000000000833",
      "00000000-0000-4000-8000-000000000815",
      "withdrawn",
      "2026-01-06T10:00:00+09:00",
      "2026-02-06T10:00:00+09:00",
    ],
    [
      "00000000-0000-4000-8000-000000000834",
      "00000000-0000-4000-8000-000000000814",
      "declined",
      "2026-01-07T10:00:00+09:00",
      "2026-01-30T10:00:00+09:00",
    ],
  ];
  for (const [id, personId, state, applied, changed] of candidacies) {
    await withDb((client) =>
      client.query(
        `INSERT INTO candidacies (id, organization_id, requisition_id, person_id, state, applied_at, state_changed_at)
         VALUES ($1, $2, $3, $4, $5, $6::timestamptz, $7::timestamptz)`,
        [id, org4, requisitionId, personId, state, applied, changed],
      ),
    );
  }

  // --- the candidate-room pair is FORMED (ADR-0143): one exposure row
  // (renders nowhere) stamps the main person × find job as engine-proposed,
  // so the room's interest card keeps its canonical verb face under the
  // pair-formation premise. Fixed instant; token resolved from the fixed id.
  {
    const mainToken = await withDb(
      async (client) =>
        (
          await client.query<{ subject_token: string }>(
            `SELECT subject_token FROM persons WHERE id = $1`,
            [VRT_FIND_PERSON_MAIN_ID],
          )
        ).rows[0]?.subject_token,
    );
    if (mainToken === undefined) throw new Error("vrt find world: main person missing");
    await recordImpressions(getDb(), { organizationId: org4 }, [
      {
        viewerToken: mainToken,
        itemKind: "person",
        itemRef: mainToken,
        surface: "web:candidate-match",
        rank: 0,
        setHash: "vrt-find-room",
        rankerVersion: "seed",
        provenance: "observed",
        occurredAt: new Date("2026-01-20T09:00:00+09:00"),
        context: { jobId: VRT_FIND_JOB_ID },
      },
    ]);
  }

  // --- the picker's terms row: a proposal of terms independent of
  // any job posting awaiting the main person's answer — the find staff as
  // recorder, a FIXED instant (the waiting chip prints the date). The row
  // renders in the candidate room and the pool panel (the same picker).
  await withDb(async (client) => {
    const staffId = (
      await client.query<{ id: string }>(`SELECT id FROM persons WHERE email = $1`, [
        VRT_FIND_STAFF_EMAIL,
      ])
    ).rows[0]?.id;
    if (staffId === undefined) throw new Error("vrt find world: staff person missing");
    await client.query(
      `INSERT INTO agreements (organization_id, person_id, thread_id, origin, recorded_by_person_id, recorded_at)
       VALUES ($1, $2, NULL, 'proposal', $3, '2026-01-21T09:30:00+09:00')`,
      [org4, VRT_FIND_PERSON_MAIN_ID, staffId],
    );
  });

  // --- the room's “Team evaluations” rollup: ONE evaluated request for
  // the main person on the find job, filed and answered by the find staff
  // (no extra person — a person changes /report and job-brief counts; no
  // UNEVALUATED item — that would surface in the /org/decisions evaluate arm and
  // the decision-fold shot). The find world has ONE staff person, so the
  // request is self-addressed (requester = evaluator) — the choke does not
  // forbid it and the room renders only the evaluator side; a second staff
  // person would change the members list and /report. The request's own
  // instant is year-anchored like the pool rows below — the request date is
  // printed only while an item is unevaluated, and this one is answered, so
  // nothing renders it today; anchoring it keeps a later open request out of
  // the same year-boundary trap. The item's evaluated_at IS printed and is
  // never compared against a year, so it stays a plain fixed instant.
  await withDb(async (client) => {
    const staffId = (
      await client.query<{ id: string }>(`SELECT id FROM persons WHERE email = $1`, [
        VRT_FIND_STAFF_EMAIL,
      ])
    ).rows[0]?.id;
    if (staffId === undefined) throw new Error("vrt find world: staff person missing");
    const requestId = (
      await client.query<{ id: string }>(
        `INSERT INTO evaluation_requests (organization_id, job_id, requester_person_id, evaluator_person_id, created_at)
         VALUES ($1, $2, $3, $3, $4::timestamptz) RETURNING id`,
        [org4, VRT_FIND_JOB_ID, staffId, vrtClockYearInstant("01-22T09:00:00+09:00")],
      )
    ).rows[0]?.id;
    await client.query(
      `INSERT INTO evaluation_request_items (organization_id, request_id, person_id, grade, aspect_answers, note, evaluated_at)
       VALUES ($1, $2, $3, 'A', $4::jsonb, 'Explains design choices clearly and could lead the platform redesign discussion.', '2026-01-23T10:00:00+09:00')`,
      [
        org4,
        requestId,
        VRT_FIND_PERSON_MAIN_ID,
        JSON.stringify([
          { aspect: "Infrastructure design experience", type: "text", answer: "S" },
          { aspect: "Operations experience", type: "text", answer: "A" },
        ]),
      ],
    );
  });

  // --- the pool: three manual members (`manual` is the whole
  // provenance vocabulary, ADR-0141) ----------------------------------------
  await withDb((client) =>
    client.query(
      `INSERT INTO talent_pools (id, organization_id, kind, name, created_at)
       VALUES ($1, $2, 'pool', 'Platform candidates', '2026-01-20T09:00:00+09:00')`,
      [VRT_FIND_POOL_ID, org4],
    ),
  );
  // Member rows print the added date through the same-year abbreviation, so
  // the month/day is fixed and the year follows the clock.
  const members: Array<[personId: string, source: string, at: Date]> = [
    [VRT_FIND_PERSON_MAIN_ID, "manual", vrtClockYearInstant("01-21T09:00:00+09:00")],
    ["00000000-0000-4000-8000-000000000813", "manual", vrtClockYearInstant("01-21T09:05:00+09:00")],
    ["00000000-0000-4000-8000-000000000814", "manual", vrtClockYearInstant("01-22T10:00:00+09:00")],
  ];
  for (const [personId, source, at] of members) {
    await withDb((client) =>
      client.query(
        `INSERT INTO talent_pool_members (organization_id, pool_id, person_id, source, created_at)
         VALUES ($1, $2, $3, $4, $5::timestamptz)`,
        [org4, VRT_FIND_POOL_ID, personId, source, at],
      ),
    );
  }
  await seedApplicationConsentParity();
}

// Require two-factor authentication in a separate organization. An administrator without
// enrollment must remain on the onboarding screen without changing the other staff
// sessions.

export const VRT_GATED_STAFF_EMAIL = "vrt-gated-admin@example.com";
const VRT_GATED_STAFF_NAME = "Goro Ito";

/** The captured gated-staff session (global-setup.vrt.ts writes it). */
export const VRT_GATED_STAFF_STORAGE_STATE = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  ".auth",
  "vrt-gated-staff.json",
);

export async function seedVrtGatedStaffWorld(): Promise<void> {
  const org5 = await withDb(
    async (client) =>
      (
        await client.query<{ id: string }>(
          // The DEFAULT would already be true; explicit so the
          // chapter's premise survives a future default flip.
          "INSERT INTO organizations (name, require_staff_two_factor) " +
            "VALUES ('VRT Setup', true) RETURNING id",
        )
      ).rows[0]?.id as string,
  );
  await withDb(async (client) => {
    const person = (
      await client.query<{ id: string }>(
        `INSERT INTO persons (name, email, resume) VALUES ($1, $2, $3) RETURNING id`,
        [VRT_GATED_STAFF_NAME, VRT_GATED_STAFF_EMAIL, RESUME(VRT_GATED_STAFF_NAME)],
      )
    ).rows[0];
    if (person === undefined) throw new Error("gated staff seed failed");
    // Admin so the waive escape hatch renders — the founder view, the
    // superset of what a member sees.
    await client.query(
      `INSERT INTO org_memberships (organization_id, person_id, role, onboarded_at) VALUES ($1, $2, 'admin', now())`,
      [org5, person.id],
    );
    const user = (
      await client.query<{ id: string }>(
        `INSERT INTO staff_auth_users (organization_id, person_id, name, email, email_verified)
         VALUES ($1, $2, $3, $4, true) RETURNING id`,
        [org5, person.id, VRT_GATED_STAFF_NAME, VRT_GATED_STAFF_EMAIL],
      )
    ).rows[0];
    await client.query(
      `INSERT INTO staff_auth_accounts (user_id, account_id, provider_id, password)
       VALUES ($1, $2, 'credential', $3)`,
      [user?.id, user?.id, E2E_STAFF_PASSWORD_HASH],
    );
  });
}

// ============================ match corpus chapter ============================
// The ONLY chunks in the VRT database (no world reindexes anything), so the
// engine's universe is exactly these six owners and every ranking below is
// fully determined: dense similarity is 1 (identical text) or 0 (anything
// else) under `embeddingFor`, BM25 hits only where texts share a token, and
// every remaining tie — zero-similarity chunks, equal BM25 scores — breaks on
// `chunks.id`, which is FIXED here (the precedent for every other VRT row).
// Chunk ids order persons A < B < K and jobs J < S1 < S2.
//
// The four texts are pairwise TOKEN-DISJOINT (no shared Latin word, no
// shared CJK character — the same property under a unigram or a whole-run
// CJK tokenizer), which is what makes the three bands land:
//
// A and B are EXISTING staff-world persons (Yui Kato / Jiro Kato) rather than
// new rows: the employer report's market snapshot counts persons rows
// against a condition-less posting (Customer Success has no axis at all), so a
// new person anywhere moves the /report baselines — a chunk row moves
// nothing but the engine.
//
//   room of J (VRT_JOB_FULL_ROOM_ID), descending combined score:
//     A «Yui Kato» TA = TJ          both retrievers rank 1 both ways  → 1.00 high
//     B «Jiro Kato» TB ∩ anything = ∅  B's own BM25 leg is EMPTY, so its one
//                                    dense ranking normalizes J to 1.0, while
//                                    J's BM25 leg (hit by A) halves B to 0.49
//                                    → harmonic ≈ 0.66 mid
//     K the seeker TK = TS1, TK ∩ TJ = ∅  dense-only on both sides → ≈ 0.49 low
//   the search world's seeker K keeps a warmed forward ranking too
//   (S1 high / S2 mid / J low) — the corpus stays two-sided so the room
//   band's three bands stay deterministic.
//
// Impressions these shots log (web:candidate-match) feed no other
// VRT surface: /report counts only the matches drawn for a candidate, and
// /org/usage is the EE web bundle's tab, absent from the community VRT lane.

/** The room's strong mutual match (TA = TJ): the staff world's Yui Kato. */
const VRT_MATCH_PERSON_STRONG_EMAIL = "vrt-candidate-3@example.com";
/** The room's one-sided match (TB shares no token with any job text): the staff world's Jiro Kato. */
const VRT_MATCH_PERSON_ONE_SIDED_EMAIL = "vrt-candidate-2@example.com";

const VRT_MATCH_TEXT_JOB = "Help us grow an AI-native talent marketplace.";
const VRT_MATCH_TEXT_SEARCH_DETAIL = "Payment systems design and operations";
const VRT_MATCH_TEXT_ONE_SIDED = "Rust Go distributed processing SRE";
const VRT_MATCH_TEXT_SEARCH_DATA = "Python machine learning models";

/**
 * Seed the match corpus over BOTH worlds (the staff world's full room and
 * the search world's seeker + jobs must already exist), then warm every
 * chunked owner's stored ranking through the real precompute engine — the
 * room band reads `match_rankings` (ADR-0072). Runs once,
 * after every world is seeded and before the session clock is frozen.
 */
export async function seedVrtMatchCorpus(): Promise<void> {
  const personIdByEmail = async (email: string): Promise<string> =>
    await withDb(async (client) => {
      const row = (
        await client.query<{ id: string }>("SELECT id FROM persons WHERE email = $1", [email])
      ).rows[0];
      if (row === undefined) throw new Error(`match corpus: ${email} is not seeded`);
      return row.id;
    });
  const strong = await personIdByEmail(VRT_MATCH_PERSON_STRONG_EMAIL);
  const oneSided = await personIdByEmail(VRT_MATCH_PERSON_ONE_SIDED_EMAIL);
  const seeker = await personIdByEmail(VRT_SEARCH_CANDIDATE_EMAIL);
  await withDb(async (client) => {
    const chunks: Array<
      [
        id: string,
        ownerType: string,
        ownerId: string,
        source: string,
        section: string,
        text: string,
      ]
    > = [
      [
        "00000000-0000-4000-8000-00000000a101",
        "job",
        VRT_JOB_FULL_ROOM_ID,
        "job",
        "description",
        VRT_MATCH_TEXT_JOB,
      ],
      [
        "00000000-0000-4000-8000-00000000a102",
        "job",
        VRT_SRCH_JOB_DETAIL_ID,
        "job",
        "description",
        VRT_MATCH_TEXT_SEARCH_DETAIL,
      ],
      [
        "00000000-0000-4000-8000-00000000a103",
        "job",
        VRT_SRCH_JOB_DATA_ID,
        "job",
        "description",
        VRT_MATCH_TEXT_SEARCH_DATA,
      ],
      [
        "00000000-0000-4000-8000-00000000a201",
        "person",
        strong,
        "resume",
        "summary",
        VRT_MATCH_TEXT_JOB,
      ],
      [
        "00000000-0000-4000-8000-00000000a202",
        "person",
        oneSided,
        "resume",
        "summary",
        VRT_MATCH_TEXT_ONE_SIDED,
      ],
      [
        "00000000-0000-4000-8000-00000000a203",
        "person",
        seeker,
        "resume",
        "summary",
        VRT_MATCH_TEXT_SEARCH_DETAIL,
      ],
    ];
    for (const [id, ownerType, ownerId, source, section, text] of chunks) {
      await client.query(
        `INSERT INTO chunks (id, owner_type, owner_id, source, section, text, embedding, embedding_model, embedding_dims)
         VALUES ($1, $2, $3, $4, $5, $6, $7::vector, $8, $9)`,
        [
          id,
          ownerType,
          ownerId,
          source,
          section,
          text,
          JSON.stringify(embeddingFor(text)),
          E2E_EMBEDDING_MODEL,
          EMBEDDING_DIMENSIONS,
        ],
      );
    }
  });
  await warmMatches();
}

// ============================ market-rate chapter ============================
// Five more organizations whose published postings and scout sends sit INSIDE
// the anonymized market window (`[now−15 months, now−3 months)`), so the
// market-rate card beside `/reports`' market tiles and `/report`'s market card — a
// fragment of the EE web bundle, whose pixels are the private side's lane to
// pin — clears every floor and renders the strip, the seeker's ▼ and the
// reply tile instead of the suppressed sentence. Every other world's postings
// are 3–12 days old, inside the lag, so without these rows the card stays suppressed
// whatever the organization count. The tables live in
// `vrt-market-seed.ts` (pure, so the helper test lane pins the floor
// arithmetic); this function only writes rows.
//
// What it deliberately does NOT create: members, organization profiles,
// external publications (the postings stay off the public list), chunks (the
// match corpus never sees them) or persons (the employer report counts every
// `persons` row against the staff world's axis-less posting). The postings
// sit in JP-27 / US-CA, outside every persona's saved location frame, so no
// `/search`, `/conditions` or market-count tile of a framed persona moves;
// the unframed candidate's `/reports` and home counts move by exactly forty.
//
// Backdates are relative to the run day's anchor in whole months, so the rows
// stay inside the window as the calendar advances (ADR-0194: the seed side
// holds still); a fixed instant would fall out of the window fifteen months
// after it was written. One replay caveat: `MW_VRT_NOW` moves this anchor,
// but the EE server's `marketTransparencySnapshot` reads the real clock, so
// a replay set far from today pushes these rows out of the window and a
// lane proving the card fails on the suppressed sentence — not a seed bug.

/** The market-rate chapter: five organizations, forty postings, twenty-five sends, eleven replies. */
export async function seedVrtMarketWorld(): Promise<void> {
  const anchor = vrtDayAnchor().toISOString();
  await withDb(async (client) => {
    for (const organization of VRT_MARKET_ORGS) {
      await client.query(
        // Explicit opt-out, the other worlds' posture; nobody signs in here.
        `INSERT INTO organizations (id, name, require_staff_two_factor) VALUES ($1, $2, false)`,
        [organization.id, organization.name],
      );
    }

    for (const posting of vrtMarketPostings()) {
      const organization = VRT_MARKET_ORGS[posting.org - 1];
      if (organization === undefined)
        throw new Error(`market seed: no organization ${posting.org}`);
      const title = `Software Engineer (${posting.currency} ${posting.org}-${posting.id.slice(-1)})`;
      const document = JSON.stringify({
        schemaVersion: JOB_POSTING_VERSION,
        title,
        description:
          "The salary ceiling of this job contributes one observation to the market range.",
        hiringOrganization: { name: organization.name },
        employmentType: "FULL_TIME",
        jobLocation: VRT_MARKET_LOCATION[posting.currency],
        baseSalary: {
          currency: posting.currency,
          min: posting.min,
          max: posting.max,
          unit: "YEAR",
        },
      });
      await client.query(
        `INSERT INTO jobs (id, organization_id, title, posting, published_at)
         VALUES ($1, $2, $3, $4, $5::timestamptz - make_interval(months => $6))`,
        [posting.id, posting.organizationId, title, document, anchor, posting.monthsAgo],
      );
      await client.query(
        `INSERT INTO job_versions (organization_id, job_id, version, posting) VALUES ($1, $2, 1, $3)`,
        [posting.organizationId, posting.id, document],
      );
    }

    // The sender token on every send: the search world's scout (any uuid
    // would do — `interests.actor_token` has no FK — but a real person's
    // token keeps the row shaped like the product writes it).
    const sender = (
      await client.query<{ subject_token: string }>(
        `SELECT subject_token FROM persons WHERE email = 'vrt-srch-staff@example.com'`,
      )
    ).rows[0];
    if (sender === undefined)
      throw new Error("market seed: the search world's scout is not seeded");
    const recipients = (
      await client.query<{ id: string; subject_token: string }>(
        `SELECT id, subject_token FROM persons WHERE id = ANY($1::uuid[]) ORDER BY id`,
        [VRT_MARKET_REPLY_RECIPIENT_IDS],
      )
    ).rows;
    if (recipients.length !== VRT_MARKET_REPLY_RECIPIENT_IDS.length) {
      throw new Error(
        `market seed: expected ${VRT_MARKET_REPLY_RECIPIENT_IDS.length} find-world recipients, found ${recipients.length}`,
      );
    }

    for (const plan of VRT_MARKET_REPLY_PLAN) {
      const job = vrtMarketReplyPosting(plan.org);
      for (const [k, recipient] of recipients.entries()) {
        const monthsAgo = plan.sendMonthsAgo[k];
        if (monthsAgo === undefined)
          throw new Error(`market seed: no send month for recipient ${k}`);
        await client.query(
          `INSERT INTO interests
             (organization_id, provenance, occurred_at, actor_token, direction, person_token, job_id, kind)
           VALUES ($1, 'provided', $2::timestamptz - make_interval(months => $3), $4, 'job_to_person', $5, $6, 'offered')`,
          [
            plan.organizationId,
            anchor,
            monthsAgo,
            sender.subject_token,
            recipient.subject_token,
            job.id,
          ],
        );
        if (k >= plan.repliers) continue;
        // The reply: the candidate's first message in the job-subject thread,
        // the day after the send. No employer participant — the market read
        // looks only for the candidate-role sender.
        const threadId = vrtMarketReplyThreadId(plan.org, k);
        await client.query(
          `INSERT INTO threads (id, organization_id, subject_kind, subject_ref, created_at)
           VALUES ($1, $2, 'job', $3, $4::timestamptz - make_interval(months => $5) + interval '1 day')`,
          [threadId, plan.organizationId, job.id, anchor, monthsAgo],
        );
        await client.query(
          `INSERT INTO thread_topics (organization_id, thread_id, kind, ref, opened_at)
           SELECT organization_id, id, 'job', subject_ref, created_at FROM threads WHERE id = $1`,
          [threadId],
        );
        await client.query(
          `INSERT INTO thread_participants (organization_id, thread_id, person_id, role)
           VALUES ($1, $2, $3, 'candidate')`,
          [plan.organizationId, threadId, recipient.id],
        );
        await client.query(
          `INSERT INTO messages (organization_id, thread_id, sender_person_id, origin, body, created_at)
           SELECT organization_id, id, $2, 'human', 'Thank you for reaching out. Please tell me more.', created_at
             FROM threads WHERE id = $1`,
          [threadId, recipient.id],
        );
      }
    }
  });
}

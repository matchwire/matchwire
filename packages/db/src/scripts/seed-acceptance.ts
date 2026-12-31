import { hashPassword } from "better-auth/crypto";
import { runMigrations } from "graphile-worker";
import { Pool } from "pg";
import {
  apiScopeBundleSlot,
  getExtensionBundle,
  loadEdition,
  notificationKindBundleSlot,
} from "@matchwire/edition";
import {
  CANDIDATE_PROFILE_VERSION,
  COMPANY_PROFILE_VERSION,
  type CandidateProfile,
  type DocDecisionInput,
  installApiScopes,
  installNotificationKinds,
  JOB_POSTING_VERSION,
  type JobPosting,
  OPEN_THREAD_INPUT_VERSION,
  POST_MESSAGE_INPUT_VERSION,
} from "@matchwire/schema";
import { and, eq, sql } from "drizzle-orm";
import {
  addAvailabilitySlot,
  addEvaluationAspect,
  addOrgMember,
  candidacies,
  candidateAuthAccounts,
  candidateAuthOauthAccessTokens,
  candidateAuthOauthClients,
  candidateAuthOauthConsents,
  candidateAuthUsers,
  closeDb,
  confirmInterviewSlot,
  createCandidateProfile,
  createImportSources,
  createJobPosting,
  evaluationRequests,
  findOpenThreadForPair,
  getCandidateProfile,
  getDb,
  interviewSlots,
  jobStaffAssignments,
  jobs,
  markPersonOnboarded,
  markStaffOnboarded,
  messages,
  mintStaffCredentialAccount,
  openThread,
  organizations,
  persons,
  postMessage,
  proposeInterviewSlot,
  proposeJobs,
  publishInterviewCompletionNotifications,
  publishJobPosting,
  readOrDrawMatchRound,
  recordCandidateInterviewVerdict,
  recordImpressions,
  recordInterest,
  recordInterviewVerdict,
  requestEvaluation,
  requisitions,
  respondToInterviewSlot,
  saveCandidateEvaluation,
  saveCandidateProfile,
  saveCompanyProfile,
  saveEvaluationRequestItem,
  saveIntent,
  scanCandidateAgentPerson,
  saveJobBrief,
  saveJobPeople,
  saveThreadWorkstate,
  setPersonTimeZone,
  staffAuthUsers,
  staffRecordViewer,
  switchThreadTopic,
  threadParticipants,
  threads,
  threadTopics,
  transitionCandidacy,
  unpublishJobPosting,
  ensureCandidacyCore,
  withTransaction,
} from "../index";
import { CANDIDATE_OR_ENGINE_VIEWER } from "../job-visibility";
import { hashOAuthToken } from "../oauth-tokens";
import { getOrCreateOccupationByName } from "./occupation-resolution";
import { getOrCreateOrganizationByName } from "./org-resolution";

/**
 * The dataset's "application" scene, in the canon's order (product canon §7:
 * an application IS the candidate expressing interest): the candidate's own
 * `interested` verb through the interests choke, then the selection record
 * through its one opening core. The core writes `requisitions` and
 * `candidacies` only; a standing ACTIVE record on the pair is reused.
 */
async function openSeededCandidacy(
  db: ReturnType<typeof getDb>,
  context: { organizationId: string },
  input: { personId: string; subjectToken: string; jobId: string; occurredAt: Date },
) {
  await recordInterest(db, context, {
    actorToken: input.subjectToken,
    direction: "person_to_job",
    kind: "interested",
    personToken: input.subjectToken,
    jobId: input.jobId,
    occurredAt: input.occurredAt,
  });
  return await withTransaction(db, (tx) =>
    ensureCandidacyCore(tx, context, {
      personId: input.personId,
      seat: { kind: "job", jobId: input.jobId },
      occurredAt: input.occurredAt,
    }),
  );
}

/**
 * The employer-side mock's canonical dataset is reproduced as real data so
 * the side-by-side walk (mock ⇄ implementation) compares like with like.
 * It deliberately targets a reset development database; this pre-launch
 * fixture does not support retroactive reseeding of live data.
 *
 *   DATABASE_URL=… pnpm --filter @matchwire/db seed-acceptance
 *
 * Seeding principles:
 * - Domain writes go through the EXISTING choke verbs; direct writes are
 *   limited to (a) INSERT-time backdating of capture rows (this directory is
 *   explicitly outside CHOKE_WRITE_PROTECTION's sweep), (b) follow-up
 *   UPDATEs on mutable working-state timestamps where the choke pins
 *   `now()` (the decision-queue integration-test posture), and (c) one
 *   staff display-name fix-up (see the mashiba UPDATE below). Staff
 *   credentials mint through org.ts's `mintStaffCredentialAccount`
 *   compose verb (the occupations CLI posture).
 * - Idempotent: fixed-name get-or-create for the org; a database already
 *   carrying the six canonical jobs is treated as seeded and left alone
 *   (re-running never double-seeds).
 * - Jobs are wired by id everywhere because titles are not unique; thread
 *   subjects are asserted against the staffed job id before the script
 *   finishes.
 */

const ORG_NAME = "Aoba Instrumentation Co., Ltd.";
/** One deterministic walking password for every seeded staff account. */
const STAFF_PASSWORD = "acceptance-walk-616";

const DAY = 24 * 60 * 60 * 1000;
const daysAgo = (days: number) => new Date(Date.now() - days * DAY);
/**
 * Miura's ONE chat with the organization (ADR-0142: the pair's chat, jobs as
 * topics) reads as one dated story across both chapters, one message a day:
 * the SRE scout opener, the four candidate-chapter scouts, then the agent
 * round-trip (4..1 days ago, chapter 1) ending on Miura's own human question.
 * The human question must be the NEWEST row — the employer reply arm decides
 * "latest is candidate-side" by `created_at DESC, id DESC`, so a tie would
 * hand the reply decision to the UUID draw.
 */
const MIURA_CHAT_DAYS = {
  sreOpener: 9,
  backendScout: 8,
  dataScout: 7,
  frontendScout: 6,
  salesEngScout: 5,
} as const;
const daysFromNow = (days: number) => new Date(Date.now() + days * DAY);

const log = (line: string) => console.log(`[seed-acceptance] ${line}`);

async function main(): Promise<void> {
  // The walkthrough drives the same writers the product does, and their
  // after-commit announcements read the edition: boot it from the process
  // env first, the way every product process does (a configured EE module
  // reacts to the seeded milestones exactly as it would in production),
  // with the loaded module's vocabularies installed next.
  await loadEdition();
  installNotificationKinds(getExtensionBundle(notificationKindBundleSlot));
  installApiScopes(getExtensionBundle(apiScopeBundleSlot));
  // The write choke points enqueue via raw SQL `graphile_worker.add_job`
  // inside their own transactions. On a freshly reset development DB the
  // queue schema does not exist until a worker boots, so install it first.
  {
    const url = process.env.DATABASE_URL;
    if (url === undefined || url === "") throw new Error("DATABASE_URL is required");
    const pool = new Pool({ connectionString: url });
    pool.on("error", (error) => console.error("queue-install pool error:", error));
    try {
      await runMigrations({ pgPool: pool });
    } finally {
      await pool.end();
    }
  }
  const db = getDb();
  try {
    // --- Organization (get-or-create by fixed name; other organizations are
    // legitimate neighbors under multi-org sign-in, never an error) ---
    // Intentional opt-out: the acceptance walkthrough signs in
    // as password-only staff with no TOTP registered — keep the organization's
    // 2FA enforcement off so the walk starts at the product surfaces, not
    // the registration gate (seed-org posture; never a production path).
    const org = await getOrCreateOrganizationByName(db, ORG_NAME, {
      requireStaffTwoFactor: false,
    });
    const organizationId = org.id;
    const context = { organizationId };
    log(`organization "${ORG_NAME}": ${organizationId}`);

    // Idempotency guard: the six canonical jobs present ⇒ already seeded.
    const existingJobs = await db
      .select({ id: jobs.id })
      .from(jobs)
      .where(eq(jobs.organizationId, organizationId));
    if (existingJobs.length >= 6) {
      log("employer chapter already present — continuing with the candidate chapter");
      await seedCandidateChapter(db);
      return;
    }

    // --- Canonical team of six -------------------------------------------
    const passwordHash = await hashPassword(STAFF_PASSWORD);
    const seedStaff = async (
      name: string,
      email: string,
      role: "admin" | "member" | "evaluator",
    ): Promise<{ personId: string; subjectToken: string }> => {
      const added = await addOrgMember(db, context, { email, name, role });
      // Seeded staff are past first-run: stamp onboarding complete so the
      // staff shell gate never bounces acceptance journeys.
      await markStaffOnboarded(db, context, { personId: added.personId });
      const [person] = await db
        .select({ id: persons.id, subjectToken: persons.subjectToken })
        .from(persons)
        .where(eq(persons.id, added.personId))
        .limit(1);
      if (person === undefined) throw new Error(`person missing for ${email}`);
      // Staff auth account through the org.ts compose verb.
      // An existing (organization, email) staff user returns created: false
      // with zero writes — the idempotent skip this seed wants.
      await mintStaffCredentialAccount(db, {
        organizationId,
        personId: person.id,
        name,
        email,
        passwordHash,
      });
      return { personId: person.id, subjectToken: person.subjectToken };
    };

    const hoshino = await seedStaff("Ao Hoshino", "hoshino@aoba-keiso.example.jp", "admin");
    const yuki = await seedStaff("Yuma Yuki", "yuki@aoba-keiso.example.jp", "member");
    const mashiba = await seedStaff("mashiba-tmp", "mashiba@aoba-keiso.example.jp", "member");
    // addOrgMember derives the display name only on person creation; fix it.
    await db
      .update(persons)
      .set({ name: "Konomi Mashiba" })
      .where(eq(persons.id, mashiba.personId));
    // This fixture updates the display name directly because the organization writer has
    // no staff rename operation.
    await db
      .update(staffAuthUsers)
      .set({ name: "Konomi Mashiba" })
      .where(
        and(
          eq(staffAuthUsers.organizationId, organizationId),
          eq(staffAuthUsers.personId, mashiba.personId),
        ),
      );
    const kotani = await seedStaff("Minori Kotani", "kotani@aoba-keiso.example.jp", "member");
    const yaegashi = await seedStaff("Akari Yaegashi", "yaegashi@aoba-keiso.example.jp", "member");
    const haida = await seedStaff("Shin Haida", "haida@aoba-keiso.example.jp", "evaluator");
    log("team of six seeded (grants: Yuki and Mashiba)");

    // --- Company profile (/company) ---
    await saveCompanyProfile(db, context, {
      profile: {
        schemaVersion: COMPANY_PROFILE_VERSION,
        // Markdown headings are `### ` — the ONLY heading level the shared
        // renderer (and the mock's renderMarkdown) supports by design.
        intro:
          "### About us\n\nWe design and install measurement and control systems for factories and industrial plants. " +
          "We keep those systems running in the field. In 2025, we began developing our own instrumentation data platform.\n\n" +
          "### What matters to us\n\nOur systems have to work on site. We build equipment that operators can rely on and repair.\n\n" +
          "### Where we work\n\nWe have offices in Sendai and Tokyo. Our engineering team works a hybrid schedule.",
        facts: [
          { label: "Founded", value: "2008" },
          { label: "Employees", value: "85" },
          { label: "Offices", value: "Sendai (headquarters) and Tokyo" },
          { label: "Business areas", value: "Instrumentation engineering and data platforms" },
        ],
        links: [{ url: "https://aoba-keiso.example.jp", label: "Company website" }],
      },
    });
    log("company profile saved");

    // --- Six canonical jobs (published_at backdated by follow-up UPDATE:
    //     the ONLY clock all three clock kinds agree on is the row itself) ---
    const posting = (title: string, description: string): JobPosting => ({
      schemaVersion: JOB_POSTING_VERSION,
      title,
      description,
      hiringOrganization: { name: ORG_NAME },
      employmentType: "FULL_TIME",
      jobLocation: "JP-04",
      baseSalary: { currency: "JPY", min: 6_000_000, max: 9_000_000, unit: "YEAR" },
      laborConditions: {
        placeOfWork: "Aoba Instrumentation headquarters, 1-1-1 Chuo, Aoba-ku, Sendai, Miyagi",
        placeOfWorkChangeScope: "Company offices in Sendai and Tokyo",
        workScopeChange: "Other duties assigned by the company",
        contractPeriod: { type: "indefinite" },
        probation: { exists: true, detail: "Three months under the same terms" },
        workingHours: { start: "09:00", end: "18:00", breakMinutes: 60, overtime: true },
        socialInsurance: ["health_insurance", "employees_pension"],
        smokingPolicy: { measures: "no_smoking_indoors" },
      },
    });
    const seedJob = async (
      title: string,
      description: string,
      publishedDaysAgo: number | null,
    ): Promise<string> => {
      const { jobId, version } = await createJobPosting(db, context, {
        posting: posting(title, description),
      });
      if (publishedDaysAgo !== null) {
        await publishJobPosting(db, context, CANDIDATE_OR_ENGINE_VIEWER, {
          jobId,
          expectedVersion: version,
          actorToken: hoshino.subjectToken,
        });
        await db
          .update(jobs)
          .set({ publishedAt: daysAgo(publishedDaysAgo) })
          .where(eq(jobs.id, jobId));
      }
      return jobId;
    };

    const sreJob = await seedJob(
      "SRE",
      "Keep our instrumentation data platform available and build the deployment systems that keep data flowing from the field.",
      45,
    );
    // Stalled: published 20 days ago, no activity for 14+ days (both the stagnation-14d predicate and the
    // 7-day window fire).
    const backendJob = await seedJob(
      "Backend Engineer",
      "Design and build APIs and time series ingestion for our instrumentation data platform.",
      20,
    );
    const pmJob = await seedJob(
      "Product Manager",
      "Learn how plant teams take measurements and set priorities for our instrumentation data platform.",
      30,
    );
    const csJob = await seedJob(
      "Customer Success",
      "Help plant teams adopt the platform after rollout and find new ways to use it.",
      25,
    );
    const keiriJob = await seedJob(
      "Accounting",
      "Manage monthly closing and cost accounting.",
      null,
    ); // Draft — the agent is not at work.
    const helpdeskJob = await seedJob(
      "IT Help Desk",
      "Set up computers and provide first-line support for internal systems.",
      90,
    );

    // Job staff assignments are wired BY ID, never by title.
    await saveJobPeople(db, context, {
      jobId: sreJob,
      actorPersonId: null,
      people: {
        owners: [yuki.personId],
        interviewers: [kotani.personId, yaegashi.personId],
      },
    });
    await saveJobPeople(db, context, {
      jobId: backendJob,
      actorPersonId: null,
      people: {
        owners: [yuki.personId],
        interviewers: [kotani.personId],
      },
    });
    await saveJobPeople(db, context, {
      jobId: pmJob,
      actorPersonId: null,
      people: {
        owners: [mashiba.personId],
        interviewers: [yaegashi.personId],
      },
    });
    // Customer Success has two owners (Mashiba + Hoshino — the r2 multi-owner ruling).
    await saveJobPeople(db, context, {
      jobId: csJob,
      actorPersonId: null,
      people: {
        owners: [mashiba.personId, hoshino.personId],
        interviewers: [kotani.personId],
      },
    });
    await saveJobPeople(db, context, {
      jobId: keiriJob,
      actorPersonId: null,
      people: { owners: [mashiba.personId], interviewers: [] },
    });
    log(
      `jobs seeded: SRE=${sreJob} BE=${backendJob} PM=${pmJob} CS=${csJob} Accounting=${keiriJob} HD=${helpdeskJob}`,
    );

    // --- Agent brief: cover full, partial, and empty states -------------------
    await saveJobBrief(db, context, {
      jobId: sreJob,
      brief: {
        meetCriteria:
          "Ask how they reduced on-call interruptions through design. I want to hear about incidents more than tool names.",
        declineCriteria: "Pass if they have no hands-on experience operating cloud systems.",
        salaryLatitude:
          "The usual range is JPY 6–9 million per year. For five or more years in SRE, we can offer up to JPY 9.5 million without executive approval.",
        talkingPoints:
          "Factories depend on a steady stream of instrument data. This role suits someone who enjoys that responsibility.",
      },
    });
    await saveJobBrief(db, context, {
      jobId: csJob,
      brief: {
        meetCriteria: "Look for experience talking directly with manufacturing staff on site.",
        declineCriteria: null,
        salaryLatitude: null,
        talkingPoints: null,
      },
    });
    // Backend, PM, and Accounting have no brief, exercising the empty-state prompt.
    log("job briefs saved (SRE complete, CS partial, others empty)");

    // Vary account age for the seven-day market counts. Include a summary and skills for
    // blind evaluation and one work entry for matching. A profile with only skills would
    // fail the material check in both directions.
    const candidateNames: Array<[string, string, number, string[]]> = [
      ["Minato Miura", "miura", 2, ["Terraform", "Kubernetes", "Datadog"]],
      ["Chiharu Ando", "ando", 4, ["Go", "PostgreSQL", "AWS"]],
      ["Itsuki Yanagida", "yanagida", 6, ["SRE", "Prometheus", "Ansible"]],
      ["Mio Shimura", "shimura", 3, ["Customer Success", "SaaS implementation"]],
      ["Koichi Okuma", "okuma", 25, ["Python", "Instrumentation and control", "PLC"]],
      ["Iroha Segawa", "segawa", 30, ["Product management", "BtoB SaaS"]],
      ["Naoya Kiryu", "kiryu", 35, ["Java", "Spring", "Oracle"]],
      ["Haruka Saotome", "saotome", 40, ["UX research", "Requirements analysis"]],
      ["Ren Kunieda", "kunieda", 45, ["Node.js", "TypeScript", "GraphQL"]],
      ["Hikaru Hasumi", "hasumi", 50, ["Infrastructure operations", "VMware"]],
      ["Kaho Suwa", "suwa", 22, ["Enterprise sales", "Implementation consulting"]],
      ["Gaku Akabane", "akabane", 28, ["Networking", "Security"]],
      ["Konoha Irie", "irie", 33, ["Accounting", "Monthly closing"]],
      ["Jin Kamiya", "kamiya", 38, ["C#", ".NET", "Azure"]],
      ["Mei Tsuchiya", "tsuchiya", 44, ["Customer support", "CRM"]],
      ["Ritsu Nonomura", "nonomura", 48, ["Data analysis", "SQL"]],
      ["Shiori Koga", "koga", 52, ["Field engineering", "Maintenance"]],
      ["Satoru Shingyoji", "shingyoji", 56, ["Embedded systems", "C++"]],
      ["Natsuki Hoashi", "hoashi", 60, ["Sales planning", "Marketing"]],
      ["Hayato Shiina", "shiina", 64, ["SRE", "GCP", "Terraform"]],
      ["Ayano Yuasa", "yuasa", 68, ["Human resources", "Labor relations"]],
      ["Haru Muguruma", "muguruma", 72, ["Help desk", "Device setup"]],
      ["Yoriko Ayanokoji", "ayanokoji", 76, ["PMO", "Project management"]],
      ["Ibuki Toda", "toda", 15, ["Backend development", "Ruby", "MySQL"]],
    ];
    const cand: Array<{ personId: string; subjectToken: string; name: string }> = [];
    for (const [name, slug, createdDaysAgo, skills] of candidateNames) {
      const resume: CandidateProfile = {
        schemaVersion: CANDIDATE_PROFILE_VERSION,
        basics: {
          name,
          summary: `My main skills are ${skills.join(", ")}.`,
        },
        skills: skills.map((skill) => ({ name: skill, provenance: "provided" as const })),
        work: [
          {
            name: "Horizon Systems Inc.",
            position: `${skills[0] ?? "Operations"} Specialist`,
            startDate: "2019-04",
            current: true,
            provenance: "provided" as const,
          },
        ],
      };
      const { personId } = await createCandidateProfile(db, {
        identityEmail: `${slug}@example.com`,
        resume,
      });
      await db
        .update(persons)
        .set({ createdAt: daysAgo(createdDaysAgo) })
        .where(eq(persons.id, personId));
      const [row] = await db
        .select({ subjectToken: persons.subjectToken })
        .from(persons)
        .where(eq(persons.id, personId))
        .limit(1);
      if (row === undefined) throw new Error(`candidate ${name} missing`);
      cand.push({ personId, subjectToken: row.subjectToken, name });
    }
    const byName = (name: string) => {
      const found = cand.find((c) => c.name === name);
      if (found === undefined) throw new Error(`unknown candidate ${name}`);
      return found;
    };
    log(`${cand.length} candidates seeded`);

    // Helper: candidacy with pinned arrival (apply occurredAt at INSERT;
    // state_changed_at by follow-up UPDATE — the mutable working-state
    // column the decision queue reads).
    const seedCandidacy = async (input: {
      who: string;
      jobId: string;
      appliedDaysAgo: number;
      to?: Array<"screening_passed" | "interviewing" | "offered" | "withdrawn" | "declined">;
      actorToken?: string;
      waitingDaysAgo?: number;
    }): Promise<string> => {
      const person = byName(input.who);
      const { candidacy } = await openSeededCandidacy(db, context, {
        personId: person.personId,
        subjectToken: person.subjectToken,
        jobId: input.jobId,
        occurredAt: daysAgo(input.appliedDaysAgo),
      });
      for (const to of input.to ?? []) {
        await transitionCandidacy(db, staffRecordViewer(context), {
          candidacyId: candidacy.id,
          to,
          actorToken:
            to === "withdrawn" ? person.subjectToken : (input.actorToken ?? yuki.subjectToken),
        });
      }
      await db
        .update(candidacies)
        .set({ stateChangedAt: daysAgo(input.waitingDaysAgo ?? input.appliedDaysAgo) })
        .where(eq(candidacies.id, candidacy.id));
      return candidacy.id;
    };

    // --- SRE (owner Yuki): active. applied/interviewing/screening_passed (+ schedule)/accepted (hire
    //     decision)/withdrawn — first half of the eight-state coverage. ---
    await seedCandidacy({ who: "Hayato Shiina", jobId: sreJob, appliedDaysAgo: 3 });
    const sreInterviewing = await seedCandidacy({
      who: "Itsuki Yanagida",
      jobId: sreJob,
      appliedDaysAgo: 12,
      to: ["interviewing"],
      waitingDaysAgo: 6,
    });
    // Confirmed FUTURE interview (not a schedule decision — already settled).
    const confirmedSlot = await proposeInterviewSlot(db, context, {
      candidacyId: sreInterviewing,
      startsAt: daysFromNow(3),
    });
    await respondToInterviewSlot(db, {
      personId: byName("Itsuki Yanagida").personId,
      slotId: confirmedSlot.id,
      response: "accepted",
    });
    await confirmInterviewSlot(db, context, {
      slotId: confirmedSlot.id,
      actorPersonId: yuki.personId,
    });
    // schedule decision for Yuki: accepted, unconfirmed, future slot.
    const sreSchedule = await seedCandidacy({
      who: "Hikaru Hasumi",
      jobId: sreJob,
      appliedDaysAgo: 10,
      to: ["screening_passed"],
      waitingDaysAgo: 8,
    });
    const sreSlot = await proposeInterviewSlot(db, context, {
      candidacyId: sreSchedule,
      startsAt: daysFromNow(10),
    });
    await respondToInterviewSlot(db, {
      personId: byName("Hikaru Hasumi").personId,
      slotId: sreSlot.id,
      response: "accepted",
    });
    await db
      .update(interviewSlots)
      .set({ respondedAt: daysAgo(2) })
      .where(eq(interviewSlots.id, sreSlot.id));
    // A past proposed slot must not produce a schedule action.
    // The choke refuses a start already passed, so propose ahead and move
    // the row back in place (the same hand that backdates `createdAt`).
    const stalePastSlot = await proposeInterviewSlot(db, context, {
      candidacyId: sreInterviewing,
      startsAt: daysFromNow(5),
    });
    await db
      .update(interviewSlots)
      .set({ createdAt: daysAgo(12), startsAt: daysAgo(5) })
      .where(eq(interviewSlots.id, stalePastSlot.id));
    const sreAccepted = await seedCandidacy({
      who: "Koichi Okuma",
      jobId: sreJob,
      appliedDaysAgo: 30,
      to: ["screening_passed", "interviewing", "offered"],
      waitingDaysAgo: 7,
    });
    await transitionCandidacy(db, staffRecordViewer(context), {
      candidacyId: sreAccepted,
      to: "accepted",
      actorToken: yuki.subjectToken,
    });
    await db
      .update(candidacies)
      .set({ stateChangedAt: daysAgo(1) })
      .where(eq(candidacies.id, sreAccepted));
    await seedCandidacy({
      who: "Gaku Akabane",
      jobId: sreJob,
      appliedDaysAgo: 15,
      to: ["withdrawn"],
      waitingDaysAgo: 9,
    });

    // --- Backend (owner Yuki): the stalled job — last activity 16 days ago. ---
    await seedCandidacy({ who: "Ibuki Toda", jobId: backendJob, appliedDaysAgo: 16 });
    await seedCandidacy({
      who: "Jin Kamiya",
      jobId: backendJob,
      appliedDaysAgo: 25,
      to: ["declined"],
      waitingDaysAgo: 18,
    });

    // --- PM (owner Mashiba): moving + evaluation requests ---
    await seedCandidacy({ who: "Iroha Segawa", jobId: pmJob, appliedDaysAgo: 2 });
    await seedCandidacy({ who: "Haruka Saotome", jobId: pmJob, appliedDaysAgo: 8 });
    const pmInterviewing = await seedCandidacy({
      who: "Yoriko Ayanokoji",
      jobId: pmJob,
      appliedDaysAgo: 14,
      to: ["interviewing"],
      actorToken: mashiba.subjectToken,
      waitingDaysAgo: 4,
    });
    void pmInterviewing;
    await seedCandidacy({
      who: "Ritsu Nonomura",
      jobId: pmJob,
      appliedDaysAgo: 11,
      to: ["screening_passed"],
      actorToken: mashiba.subjectToken,
      waitingDaysAgo: 5,
    });
    await seedCandidacy({
      who: "Natsuki Hoashi",
      jobId: pmJob,
      appliedDaysAgo: 20,
      to: ["declined"],
      actorToken: mashiba.subjectToken,
      waitingDaysAgo: 10,
    });
    // The PM job's evaluation form — both lanes, all three aspect types, so
    // the evaluation face renders each answer widget in an acceptance walk.
    // Deliberately defined AFTER the transitions above: those decisions
    // predate the definitions (nothing recorded), while every LATER
    // document-stage decision on this job must answer the required doc
    // aspect (the choke blocks it structurally, seeds included).
    const pmDocAspects = [
      {
        type: "choice" as const,
        label: "Application review",
        required: true,
        options: ["Definitely interview", "Interview to learn more", "Pass"],
      },
      {
        type: "multi" as const,
        label: "Interview topics",
        required: false,
        options: ["Scope of the role", "Contact with field teams", "Employment terms"],
      },
      { type: "text" as const, label: "Application notes", required: false },
    ];
    const pmInterviewAspects = [
      {
        type: "choice" as const,
        label: "Field team communication",
        required: true,
        options: ["Can work independently", "Needs support"],
      },
      {
        type: "multi" as const,
        label: "Standout strengths",
        required: false,
        options: ["Structured thinking", "Follow-through", "Listening"],
      },
      { type: "text" as const, label: "Interview notes", required: true },
    ];
    for (const [stage, laneAspects] of [
      ["doc", pmDocAspects],
      ["interview", pmInterviewAspects],
    ] as const) {
      for (const aspect of laneAspects) {
        await addEvaluationAspect(
          db,
          context,
          { personId: mashiba.personId },
          { jobId: pmJob, stage, aspect },
        );
      }
    }

    // Open evaluate decision for Haida (the evaluator's ONE arm).
    const evalOpen = await requestEvaluation(
      db,
      context,
      { personId: null },
      {
        jobId: pmJob,
        requesterPersonId: mashiba.personId,
        evaluatorPersonId: haida.personId,
        personIds: [byName("Iroha Segawa").personId, byName("Haruka Saotome").personId],
      },
    );
    await db
      .update(evaluationRequests)
      .set({ createdAt: daysAgo(3) })
      .where(eq(evaluationRequests.id, evalOpen.request.id));
    // A COMPLETED evaluation (grade landed → the request reads as done).
    const evalDone = await requestEvaluation(
      db,
      context,
      { personId: null },
      {
        jobId: pmJob,
        requesterPersonId: mashiba.personId,
        evaluatorPersonId: haida.personId,
        personIds: [byName("Yoriko Ayanokoji").personId],
      },
    );
    await db
      .update(evaluationRequests)
      .set({ createdAt: daysAgo(9) })
      .where(eq(evaluationRequests.id, evalDone.request.id));
    await saveCandidateEvaluation(
      db,
      context,
      { personId: null },
      {
        personId: byName("Yoriko Ayanokoji").personId,
        grade: "A",
        note: "Their extensive PMO experience should help them bridge the gap between field and product teams.",
      },
    );

    // --- Screening record and handoff: Natsuki Hoashi reapplies after
    //     a decline frees a new candidacy. The PM job's screening
    //     stage has a required criterion, so passing screening must answer it —
    //     the recording rides the decision, and the interview-origin request
    //     that follows opens with her handoff on the evaluation page. ---
    const pmDecidedCandidacyId = await seedCandidacy({
      who: "Natsuki Hoashi",
      jobId: pmJob,
      appliedDaysAgo: 6,
    });
    await transitionCandidacy(db, staffRecordViewer(context), {
      candidacyId: pmDecidedCandidacyId,
      to: "screening_passed",
      actorToken: mashiba.subjectToken,
      occurredAt: daysAgo(5),
      docDecision: {
        aspectAnswers: [
          { type: "choice", answer: "Definitely interview" },
          { type: "multi", answer: ["Scope of the role", "Employment terms"] },
          null,
        ],
        decidingNote:
          "The new application gives more detail about their work history and clearly explains their PMO experience.",
        handoffNote: "Ask how they communicated with field teams on a recent project.",
      },
    });
    const evalHandoff = await requestEvaluation(
      db,
      context,
      { personId: null },
      {
        jobId: pmJob,
        requesterPersonId: mashiba.personId,
        evaluatorPersonId: haida.personId,
        personIds: [byName("Natsuki Hoashi").personId],
      },
    );
    // The workflow-filed shape: origin drives the interview lane and the
    // handoff block. An interview request has no named requester.
    await db
      .update(evaluationRequests)
      .set({ origin: "interview", requesterPersonId: null, createdAt: daysAgo(2) })
      .where(eq(evaluationRequests.id, evalHandoff.request.id));

    // Keep more than ten items in Hoshino's queue to exercise pagination across decision
    // kinds.
    const csAdvance: Array<[string, number, boolean]> = [
      ["Mio Shimura", 1, false],
      ["Kaho Suwa", 2, false],
      ["Mei Tsuchiya", 4, false],
      ["Shiori Koga", 5, false],
      ["Ayano Yuasa", 6, false],
      ["Chiharu Ando", 7, false],
      ["Minato Miura", 8, true],
      ["Haru Muguruma", 9, true],
      ["Konoha Irie", 10, true],
    ];
    const csCandidacyByName = new Map<string, string>();
    for (const [who, waitingDaysAgo, interviewing] of csAdvance) {
      csCandidacyByName.set(
        who,
        await seedCandidacy({
          who,
          jobId: csJob,
          appliedDaysAgo: waitingDaysAgo + 3,
          to: interviewing ? ["interviewing"] : undefined,
          actorToken: mashiba.subjectToken,
          waitingDaysAgo,
        }),
      );
    }

    // --- Post-interview decisions: the CS interview has three attendees,
    //     owners Mashiba and Hoshino and interviewer Kotani. The scan files requests
    //     for Minato Miura's completed interview with no verdict. Only Kotani responds.
    //     Check the home and queue count of 1/3, the detail comparison rail and
    //     Hoshino's evaluation link. Konoha Irie already advanced with a deciding
    //     factor. The card leaves the queue, the candidacy stays at interviewing
    //     and the record shows the stage label. ---
    const csInterviewAspects = [
      {
        type: "choice" as const,
        label: "Customer adoption",
        required: false,
        options: ["Can work independently", "Needs support"],
      },
      { type: "text" as const, label: "Interview notes", required: false },
    ];
    for (const aspect of csInterviewAspects) {
      await addEvaluationAspect(
        db,
        context,
        { personId: mashiba.personId },
        { jobId: csJob, stage: "interview", aspect },
      );
    }
    const seedDoneCsInterview = async (who: string, daysSince: number): Promise<string> => {
      const candidacyId = csCandidacyByName.get(who);
      if (candidacyId === undefined) throw new Error(`no CS candidacy for ${who}`);
      const slot = await proposeInterviewSlot(db, context, {
        candidacyId,
        startsAt: daysFromNow(1),
      });
      await respondToInterviewSlot(db, {
        personId: byName(who).personId,
        slotId: slot.id,
        response: "accepted",
      });
      await confirmInterviewSlot(db, context, { slotId: slot.id, actorPersonId: mashiba.personId });
      // The interview happened (mutable row moves into the past).
      await db
        .update(interviewSlots)
        .set({ startsAt: daysAgo(daysSince), respondedAt: daysAgo(daysSince + 1) })
        .where(eq(interviewSlots.id, slot.id));
      return slot.id;
    };
    const miuraSlotId = await seedDoneCsInterview("Minato Miura", 2);
    const irieSlotId = await seedDoneCsInterview("Konoha Irie", 4);
    // The production trigger: the completion scan creates the attendees' assignments
    // (idempotent per (interview, evaluator)) and publishes the pings.
    await publishInterviewCompletionNotifications(db);
    // Kotani evaluates Miura, giving the comparison one row of answers.
    // Mashiba stays pending and the viewer Hoshino keeps the evaluation link.
    const [kotaniRequest] = await db
      .select({ id: evaluationRequests.id })
      .from(evaluationRequests)
      .where(
        and(
          eq(evaluationRequests.organizationId, organizationId),
          eq(evaluationRequests.origin, "interview"),
          eq(evaluationRequests.interviewSlotId, miuraSlotId),
          eq(evaluationRequests.evaluatorPersonId, kotani.personId),
        ),
      );
    if (kotaniRequest === undefined)
      throw new Error("Kotani's interview evaluation request was not filed");
    await saveEvaluationRequestItem(db, context, {
      requestId: kotaniRequest.id,
      actorPersonId: kotani.personId,
      personId: byName("Minato Miura").personId,
      grade: "A",
      aspectAnswers: [
        {
          aspect: "Customer adoption",
          type: "choice",
          answer: "Can work independently",
        },
        {
          aspect: "Interview notes",
          type: "text",
          answer:
            "They understand what happens during rollout and suggested ways to keep existing customers engaged.",
        },
      ],
      note: "They gave concrete examples of helping customers adopt the product.",
    });
    // Mashiba's pending request matches the mock. The request dates
    // from 60 hours ago (two days), the reminder from 36 hours ago (yesterday).
    // Relative offsets survive midnight and follow the initial 24-hour cadence.
    const hoursAgo = (hours: number) => new Date(Date.now() - hours * 60 * 60 * 1000);
    const [mashibaRequest] = await db
      .select({ id: evaluationRequests.id })
      .from(evaluationRequests)
      .where(
        and(
          eq(evaluationRequests.organizationId, organizationId),
          eq(evaluationRequests.origin, "interview"),
          eq(evaluationRequests.interviewSlotId, miuraSlotId),
          eq(evaluationRequests.evaluatorPersonId, mashiba.personId),
        ),
      );
    if (mashibaRequest === undefined)
      throw new Error("Mashiba's interview evaluation request was not filed");
    await db
      .update(evaluationRequests)
      .set({ createdAt: hoursAgo(60), lastRemindedAt: hoursAgo(36), reminderCount: 1 })
      .where(eq(evaluationRequests.id, mashibaRequest.id));
    // Irie tests recording the deciding factor alongside the action.
    await recordInterviewVerdict(db, context, {
      slotId: irieSlotId,
      verdict: "passed",
      actorToken: mashiba.subjectToken,
      decision: {
        decidingNote:
          "They quickly picked up on how the customer felt. Advance them to the next round.",
      },
    });
    // schedule decision on CS (lands on Hoshino+Mashiba).
    const csSchedule = await seedCandidacy({
      who: "Ren Kunieda",
      jobId: csJob,
      appliedDaysAgo: 12,
      to: ["screening_passed"],
      actorToken: mashiba.subjectToken,
      waitingDaysAgo: 6,
    });
    const csSlot = await proposeInterviewSlot(db, context, {
      candidacyId: csSchedule,
      startsAt: daysFromNow(7),
    });
    await respondToInterviewSlot(db, {
      personId: byName("Ren Kunieda").personId,
      slotId: csSlot.id,
      response: "accepted",
    });
    await db
      .update(interviewSlots)
      .set({ respondedAt: daysAgo(2) })
      .where(eq(interviewSlots.id, csSlot.id));
    // Four days at the offer stage puts this candidate past the three-day threshold.
    await seedCandidacy({
      who: "Naoya Kiryu",
      jobId: csJob,
      appliedDaysAgo: 22,
      to: ["screening_passed", "interviewing", "offered"],
      actorToken: mashiba.subjectToken,
      waitingDaysAgo: 4,
    });

    // --- Internal Help Desk: filled and closed (converted history + unpublish). ---
    const hdCandidacy = await seedCandidacy({
      who: "Satoru Shingyoji",
      jobId: helpdeskJob,
      appliedDaysAgo: 80,
      to: ["screening_passed", "interviewing", "offered"],
      waitingDaysAgo: 50,
    });
    await transitionCandidacy(db, staffRecordViewer(context), {
      candidacyId: hdCandidacy,
      to: "accepted",
      actorToken: hoshino.subjectToken,
    });
    await transitionCandidacy(db, staffRecordViewer(context), {
      candidacyId: hdCandidacy,
      to: "converted",
      actorToken: hoshino.subjectToken,
      employment: { startDate: "2026-06-01", title: "IT Help Desk" },
    });
    await db
      .update(candidacies)
      .set({ stateChangedAt: daysAgo(45) })
      .where(eq(candidacies.id, hdCandidacy));
    // The posting was never re-saved after creation, so its content version
    // is still 1 (publish/unpublish move `published_at`, not the version).
    await unpublishJobPosting(db, context, CANDIDATE_OR_ENGINE_VIEWER, {
      jobId: helpdeskJob,
      expectedVersion: 1,
    });
    log("candidacies seeded (8/8 states covered; CS paging volume in place)");

    // Build historical conversations from supported events so the inbox can load them
    // using the same readers as live conversations.
    const conversationBody = (name: string, jobTitle: string) =>
      `Hi ${name}, we are the hiring team at Aoba Instrumentation. After reviewing your experience, we would love to discuss our ${jobTitle} role with you.`;
    const seedConversationScene = async (input: {
      senderPersonId: string;
      senderToken: string;
      personId: string;
      personToken: string;
      jobId: string;
      body: string;
    }) => {
      const thread = await openThread(db, {
        schemaVersion: OPEN_THREAD_INPUT_VERSION,
        organizationId: organizationId,
        subject: { kind: "job", ref: input.jobId },
        participants: [
          { personId: input.personId, role: "candidate" },
          { personId: input.senderPersonId, role: "employer" },
        ],
      });
      const opener = await postMessage(
        db,
        {
          schemaVersion: POST_MESSAGE_INPUT_VERSION,
          threadId: thread.id,
          senderPersonId: input.senderPersonId,
          body: input.body,
        },
        "employer",
      );
      // The pair-formation premise (ADR-0143): the scene's employer verb
      // presumes an engine proposal, so stamp one exposure row first.
      await recordImpressions(db, context, [
        {
          viewerToken: input.senderToken,
          itemKind: "person",
          itemRef: input.personToken,
          surface: "web:candidate-match",
          rank: 0,
          setHash: "seed-acceptance",
          rankerVersion: "seed",
          provenance: "observed",
          occurredAt: new Date(),
          context: { jobId: input.jobId },
        },
      ]);
      await recordInterest(db, context, {
        actorToken: input.senderToken,
        direction: "job_to_person",
        kind: "offered",
        personToken: input.personToken,
        jobId: input.jobId,
      });
      return { thread, message: opener.message };
    };
    const yanagida = byName("Itsuki Yanagida");
    await seedConversationScene({
      senderPersonId: hoshino.personId,
      senderToken: hoshino.subjectToken,
      personId: yanagida.personId,
      personToken: yanagida.subjectToken,
      jobId: sreJob,
      body: conversationBody("Itsuki", "SRE"),
    });
    const miuraSeed = byName("Minato Miura");
    const sreConversation = await seedConversationScene({
      senderPersonId: yuki.personId,
      senderToken: yuki.subjectToken,
      personId: miuraSeed.personId,
      personToken: miuraSeed.subjectToken,
      jobId: sreJob,
      body: conversationBody("Minato", "SRE"),
    });
    const segawa = byName("Iroha Segawa");
    await seedConversationScene({
      senderPersonId: mashiba.personId,
      senderToken: mashiba.subjectToken,
      personId: segawa.personId,
      personToken: segawa.subjectToken,
      jobId: pmJob,
      body: conversationBody("Iroha", "Product Manager"),
    });

    // Agent round-trip fold demo: on Miura's SRE scout thread the two agents exchange 3 consecutive agent
    // messages, then the CANDIDATE human asks an unresolved question, producing a reply decision owned by the
    // SRE owner Yuki.
    const backdateMessage = async (messageId: string, days: number) => {
      await db
        .update(messages)
        .set({ createdAt: daysAgo(days) })
        .where(eq(messages.id, messageId));
    };
    // The SRE opener is the oldest row of Miura's one chat: nine days back, with
    // the arrival system row (`threads.created_at`) and the SRE topic's
    // `opened_at` — the instant the chat opened on that job — one minute before
    // it, so the arrival never renders after the conversation it starts.
    await backdateMessage(sreConversation.message.id, MIURA_CHAT_DAYS.sreOpener);
    const sreOpenedAt = new Date(daysAgo(MIURA_CHAT_DAYS.sreOpener).getTime() - 60 * 1000);
    await db
      .update(threads)
      .set({ createdAt: sreOpenedAt })
      .where(eq(threads.id, sreConversation.thread.id));
    await db
      .update(threadTopics)
      .set({ openedAt: sreOpenedAt })
      .where(
        and(eq(threadTopics.threadId, sreConversation.thread.id), eq(threadTopics.ref, sreJob)),
      );
    const miura = byName("Minato Miura");
    const m1 = await postMessage(
      db,
      {
        schemaVersion: POST_MESSAGE_INPUT_VERSION,
        threadId: sreConversation.thread.id,
        senderPersonId: miura.personId,
        origin: "agent",
        body: "I'm Minato Miura's AI representative. Minato has five years in infrastructure operations and works with Terraform and Kubernetes. Minato prefers hybrid work and an annual salary of at least JPY 7 million.",
      },
      "candidate",
    );
    await backdateMessage(m1.message.id, 4);
    const m2 = await postMessage(
      db,
      {
        schemaVersion: POST_MESSAGE_INPUT_VERSION,
        threadId: sreConversation.thread.id,
        senderPersonId: yuki.personId,
        origin: "agent",
        body: "I'm Aoba Instrumentation's AI representative. Those terms fit our range. In this role, Minato would design the on-call rotation from the start. Could we meet online first?",
      },
      "employer",
    );
    await backdateMessage(m2.message.id, 3);
    const m3 = await postMessage(
      db,
      {
        schemaVersion: POST_MESSAGE_INPUT_VERSION,
        threadId: sreConversation.thread.id,
        senderPersonId: miura.personId,
        origin: "agent",
        body: "I'm Minato's AI representative. I'm checking availability for next Tuesday, Wednesday or Thursday evening. I'll let you know as soon as I can confirm.",
      },
      "candidate",
    );
    await backdateMessage(m3.message.id, 2);
    const m4 = await postMessage(
      db,
      {
        schemaVersion: POST_MESSAGE_INPUT_VERSION,
        threadId: sreConversation.thread.id,
        senderPersonId: miura.personId,
        body: "This is Minato. How many times a month would I be on call? I'd like to know how it would fit into my schedule.",
      },
      "candidate",
    );
    await backdateMessage(m4.message.id, 1);

    // Three CS reply threads (latest message from the candidate → Hoshino + Mashiba's turn).
    const seedReplyThread = async (input: {
      who: string;
      jobId: string;
      employerId: string;
      opener: string;
      candidateBody: string;
      waitingDays: number;
      workstate?: { status: "in_progress" | "closed"; assigneePersonId?: string };
    }) => {
      const person = byName(input.who);
      const thread = await openThread(db, {
        schemaVersion: OPEN_THREAD_INPUT_VERSION,
        organizationId: organizationId,
        subject: { kind: "job", ref: input.jobId },
        participants: [
          { personId: person.personId, role: "candidate" },
          { personId: input.employerId, role: "employer" },
        ],
      });
      const opener = await postMessage(
        db,
        {
          schemaVersion: POST_MESSAGE_INPUT_VERSION,
          threadId: thread.id,
          senderPersonId: input.employerId,
          body: input.opener,
        },
        "employer",
      );
      await backdateMessage(opener.message.id, input.waitingDays + 2);
      const replyMsg = await postMessage(
        db,
        {
          schemaVersion: POST_MESSAGE_INPUT_VERSION,
          threadId: thread.id,
          senderPersonId: person.personId,
          body: input.candidateBody,
        },
        "candidate",
      );
      await backdateMessage(replyMsg.message.id, input.waitingDays);
      if (input.workstate !== undefined) {
        await saveThreadWorkstate(
          db,
          context,
          { threadId: thread.id, patch: input.workstate },
          { personId: input.employerId },
        );
      }
      return thread.id;
    };
    await seedReplyThread({
      who: "Mio Shimura",
      jobId: csJob,
      employerId: hoshino.personId,
      opener:
        "Hi Mio, we've reviewed your application. Could you tell us about the most recent product you worked on?",
      candidateBody:
        "Thanks. I spent three years in customer success for a SaaS implementation tool. I can share my onboarding plans. When might we meet for an interview?",
      waitingDays: 1,
    });
    await seedReplyThread({
      who: "Kaho Suwa",
      jobId: csJob,
      employerId: mashiba.personId,
      opener:
        "Hi Kaho, thanks for applying. Could you tell us about your experience working with customers in manufacturing?",
      candidateBody:
        "I consulted on software rollouts for factories in my last role. How much of the work is on site versus remote?",
      waitingDays: 2,
      workstate: { status: "in_progress", assigneePersonId: hoshino.personId },
    });
    await seedReplyThread({
      who: "Mei Tsuchiya",
      jobId: csJob,
      employerId: hoshino.personId,
      opener: "Hi Mei, I'm writing to schedule your first interview.",
      candidateBody: "Thanks. Tuesday works best for me early next week. Will we meet online?",
      waitingDays: 3,
    });
    // One completed thread exercises the status filter.
    await seedReplyThread({
      who: "Shiori Koga",
      jobId: csJob,
      employerId: mashiba.personId,
      opener: "Hi Shiori, we've reviewed your application and will be in touch soon.",
      candidateBody: "Thank you. I look forward to hearing from you.",
      waitingDays: 6,
      workstate: { status: "closed", assigneePersonId: mashiba.personId },
    });
    // The latest message of the closed thread is the candidate's. The reply arm
    // reads open chats alone, so this one is no reply decision.
    log("inbox threads seeded (scouts + CS replies + agent fold demo)");

    // --- Scheduling availability: Hoshino's own slots, one agent slot, and one hidden past slot. ---
    await addAvailabilitySlot(db, {
      personId: hoshino.personId,
      startsAt: daysFromNow(2),
      endsAt: new Date(daysFromNow(2).getTime() + 2 * 60 * 60 * 1000),
      source: "manual",
    });
    await addAvailabilitySlot(db, {
      personId: hoshino.personId,
      startsAt: daysFromNow(4),
      endsAt: new Date(daysFromNow(4).getTime() + 3 * 60 * 60 * 1000),
      source: "agent",
    });
    await addAvailabilitySlot(db, {
      personId: hoshino.personId,
      startsAt: daysAgo(3),
      endsAt: new Date(daysAgo(3).getTime() + 2 * 60 * 60 * 1000),
      source: "manual",
    });
    await addAvailabilitySlot(db, {
      personId: kotani.personId,
      startsAt: daysFromNow(5),
      endsAt: new Date(daysFromNow(5).getTime() + 2 * 60 * 60 * 1000),
      source: "manual",
    });

    // --- Connections and integrations: the job webhook endpoints and the API
    //     keys are the EE module's own seed's business. ---

    // --- Wiring assertion: every seeded job-subject
    //     thread must reference a job that job_staff_assignments staffs. ---
    const threadRows = await db.execute(
      `SELECT t.id, t.subject_ref FROM threads t
       WHERE t.organization_id = '${organizationId}' AND t.subject_kind = 'job'
         AND NOT EXISTS (SELECT 1 FROM job_staff_assignments a WHERE a.job_id = t.subject_ref::uuid AND a.organization_id = t.organization_id)`,
    );
    const orphanRows = (threadRows as unknown as { rows: unknown[] }).rows ?? [];
    if (orphanRows.length > 0) {
      throw new Error(
        `${orphanRows.length} thread(s) reference a job with no staff assignment — id wiring broke`,
      );
    }
    log("thread⇄job_staff_assignments id wiring asserted");

    log("");
    log("=== acceptance seed complete ===");
    log(`sign in at /org/signin — password for every staff account: ${STAFF_PASSWORD}`);
    log("  fullStaff : hoshino@aoba-keiso.example.jp (Hoshino, recruiting administrator)");
    log("  owner     : yuki@aoba-keiso.example.jp (Yuki)");
    log("  evaluator : haida@aoba-keiso.example.jp (Shin Haida)");

    await seedCandidateChapter(db);
  } finally {
    await closeDb();
  }
}

/**
 * Promotes one existing seeded candidate (Minato Miura) to the walkthrough user for the candidate-side acceptance
 * walk, plus a day-1 persona for the onboarding empty-state contrast. It uses choke verbs for domain writes;
 * direct writes are limited to (a) the better-auth candidate tables (the staff-chapter precedent), (b)
 * INSERT-time backdating and follow-up UPDATEs on mutable working-state timestamps. Idempotent: the walking
 * candidate's auth row present ⇒ the chapter treats itself as seeded.
 *
 * What it adds on top of the employer world:
 * - Miura's decisions, per kind (the page never states a total): proposal×1 (the company's proposal of
 *   terms independent of any job posting — the seat `/decisions/proposal/<organization id>`), slot×3
 *   (CS/QA/Infrastructure), continue×2 and material×4, plus match×5 — the cards under "matched jobs" that
 *   carry the company's job proposals (SRE/Backend/Data/Frontend/Sales engineer). Those five scouts fold
 *   into the pair's ONE chat (ADR-0142); the chat itself carries no decision — a chat with no verb of the
 *   person's is a room to read and reply in.
 * - All four progress categories appear: scheduling (CS/QA), awaiting (Infrastructure), meeting (Product
 *   Support), and screening (Internal SE), plus one completed item (declined PM application).
 * - The report has real data for the salary-band tile, transitions inside the 30-day window, and pairs that
 *   support anecdotes. Miura's own ledger (`agent_activity_events`) stays empty — he is in selection at the
 *   company, and the engine never draws a company's jobs for a person it is already in selection with
 *   (ADR-0136) — so the first two funnel stages of HIS report remain honestly empty.
 * - Three import drafts (including one conflict), conditions/intent, and real data for all four settings panels.
 * - A third candidate (Kasai) whose ONLY relation to the company is a match card: the production scan core
 *   writes the ledger and the real draw puts out the card (round 1, one `impressions` row, one note-draft
 *   job), so the engine-origin card's own paths — pass, undo, round note and owner matches
 *   — can be walked on seed data. Nothing is written to `match_cards` or the ledger directly; the same pair
 *   stands on the job owner's side by ADR-0235 §5 with no employer-side seed.
 */
/** One deterministic walking password for every seeded candidate account (a local fixture, not a secret). */
const CANDIDATE_PASSWORD = "acceptance-walk-594"; // betterleaks:allow
const CANDIDATE_EMAIL = "miura@example.com";
const DAY1_EMAIL = "hoshikawa@example.com";
const MATCHED_EMAIL = "kasai@example.com";
const MATCHED_NAME = "Saku Kasai";

interface SeedPosting {
  title: string;
  description: string;
  salary: { min: number; max: number };
}

async function seedCandidateChapter(db: ReturnType<typeof getDb>): Promise<void> {
  const [org] = await db
    .select({ id: organizations.id })
    .from(organizations)
    .where(eq(organizations.name, ORG_NAME))
    .limit(1);
  if (org === undefined) {
    throw new Error("candidate chapter requires the employer organization");
  }
  const organizationId = org.id;
  const context = { organizationId };

  // Idempotency guard: the walking candidate can already sign in ⇒ seeded.
  const [already] = await db
    .select({ id: candidateAuthUsers.id })
    .from(candidateAuthUsers)
    .where(eq(candidateAuthUsers.email, CANDIDATE_EMAIL))
    .limit(1);
  if (already !== undefined) {
    log("candidate chapter already seeded (no-op)");
    return;
  }

  const personByName = async (name: string) => {
    const [row] = await db
      .select({ id: persons.id, subjectToken: persons.subjectToken })
      .from(persons)
      .where(eq(persons.name, name))
      .limit(1);
    if (row === undefined) {
      throw new Error(`person ${name} missing from the employer seed`);
    }
    return row;
  };
  const staffByEmail = async (email: string) => {
    const [row] = await db
      .select({ personId: staffAuthUsers.personId })
      .from(staffAuthUsers)
      .where(
        and(eq(staffAuthUsers.organizationId, organizationId), eq(staffAuthUsers.email, email)),
      )
      .limit(1);
    if (row === undefined) throw new Error(`staff ${email} missing from the employer seed`);
    const [person] = await db
      .select({ id: persons.id, subjectToken: persons.subjectToken })
      .from(persons)
      .where(eq(persons.id, row.personId))
      .limit(1);
    if (person === undefined) throw new Error(`staff person missing for ${email}`);
    return person;
  };
  const jobByTitle = async (title: string) => {
    const [row] = await db
      .select({ id: jobs.id })
      .from(jobs)
      .where(
        and(eq(jobs.organizationId, organizationId), sql`${jobs.posting}->>'title' = ${title}`),
      )
      .limit(1);
    if (row === undefined) throw new Error(`job ${title} missing from the employer seed`);
    return row.id;
  };

  const hoshino = await staffByEmail("hoshino@aoba-keiso.example.jp");
  const yuki = await staffByEmail("yuki@aoba-keiso.example.jp");
  const mashiba = await staffByEmail("mashiba@aoba-keiso.example.jp");
  const kotani = await staffByEmail("kotani@aoba-keiso.example.jp");
  const miura = await personByName("Minato Miura");
  const backendJob = await jobByTitle("Backend Engineer");
  const pmJob = await jobByTitle("Product Manager");
  const csJob = await jobByTitle("Customer Success");

  // Enrich through the candidate-profile choke point. The first work entry has
  // a long summary and no highlights (an imported profile's usual shape);
  // desiredSalaries supplies the report's salary-band tile.
  const record = await getCandidateProfile(db, miura.id);
  if (record === null) throw new Error("walking candidate profile missing");
  // Desired occupations are rows of `occupations` (ADR-0237): a word the vocabulary has no label for
  // becomes a row of its own (`esco_uri NULL`), found again on re-run by its normalized name.
  const sreOccupation = await getOrCreateOccupationByName(db, "SRE");
  const infraOccupation = await getOrCreateOccupationByName(db, "Infrastructure Engineer");
  const enriched: CandidateProfile = {
    ...record.resume,
    basics: {
      ...record.resume.basics,
      summary:
        "I have nine years of experience in infrastructure operations and SRE, specializing in monitoring, automation and cloud migration.",
    },
    work: [
      {
        name: "Tohoku Cloud Services Inc.",
        position: "Infrastructure Engineer",
        startDate: "2021-04",
        current: true,
        summary:
          "I maintain virtualization and container environments for our internal cloud operations team. " +
          "Alongside daily monitoring, I automated configuration management and moved most manual server setup into code. " +
          "I proposed a new on-call rotation and led the redesign to spread the workload evenly. " +
          "I now lead a monitoring migration project, from gathering requirements to planning a phased rollout.",
        provenance: "provided",
      },
      {
        name: "Sendai IT Solutions Inc.",
        position: "Server Operations Specialist",
        startDate: "2017-04",
        endDate: "2021-03",
        summary: "Operated servers and responded to incidents for client systems.",
        highlights: [
          "Rewrote the monitoring handover guide and halved training time for new staff",
          "Scripted routine releases to cut deployment time substantially",
        ],
        provenance: "provided",
      },
    ],
    education: [
      {
        institution: "Tohoku Institute of Technology",
        area: "Computer Science",
        studyType: "Bachelor's degree",
        startDate: "2013-04",
        endDate: "2017-03",
        provenance: "provided",
      },
    ],
    certificates: [
      {
        name: "Fundamental Information Technology Engineer",
        date: "2018-11",
        issuer: "IPA",
        provenance: "provided",
      },
    ],
    desiredSalaries: [{ currency: "JPY", min: 7_000_000, max: 9_000_000, unit: "YEAR" }],
    currentSalary: { currency: "JPY", amount: 6_200_000, provenance: "provided" },
    desiredLocations: ["JP-04", "JP-13"],
    desiredOccupations: [
      { id: sreOccupation.id, name: sreOccupation.name },
      { id: infraOccupation.id, name: infraOccupation.name },
    ],
    desiredOfficeFrequency: { min: "remote_only", max: "office_1_2_days" },
  };
  const savedProfile = await saveCandidateProfile(db, {
    personId: miura.id,
    resume: enriched,
    expectedVersion: record.version,
  });
  await saveIntent(db, {
    personId: miura.id,
    intent: {
      mobility: "actively_looking",
      sideJobDesire: "not_open",
      availability: { earliestStartDate: "2026-10" },
    },
    expectedVersion: savedProfile.version,
  });
  await setPersonTimeZone(db, { personId: miura.id, timeZone: "Asia/Tokyo" });
  log("walking candidate profile enriched (Minato Miura — actively_looking, openToWork derived)");

  // --- Candidate auth (better-auth candidate realm — the staff-chapter
  //     direct-INSERT precedent) + onboarding stamp. ---
  const candidatePasswordHash = await hashPassword(CANDIDATE_PASSWORD);
  const seedCandidateAuth = async (personId: string, name: string, email: string) => {
    const [user] = await db
      .insert(candidateAuthUsers)
      .values({ personId, name, email, emailVerified: true })
      .returning({ id: candidateAuthUsers.id });
    if (user === undefined) throw new Error("candidate auth insert returned no row");
    await db.insert(candidateAuthAccounts).values({
      userId: user.id,
      accountId: user.id,
      providerId: "credential",
      password: candidatePasswordHash,
    });
    return user.id;
  };
  const miuraAuthUserId = await seedCandidateAuth(miura.id, "Minato Miura", CANDIDATE_EMAIL);
  await markPersonOnboarded(db, { personId: miura.id });

  // Day-1 persona: fresh profile, NOT onboarded (the onboarding three-surface empty states —
  // profile/conditions/ready — need a real day-1 session).
  const day1 = await createCandidateProfile(db, {
    identityEmail: DAY1_EMAIL,
    resume: {
      schemaVersion: CANDIDATE_PROFILE_VERSION,
      basics: { name: "Mirai Hoshikawa" },
    },
  });
  await seedCandidateAuth(day1.personId, "Mirai Hoshikawa", DAY1_EMAIL);
  log("candidate sessions seeded (walking + day1)");

  // --- New published jobs: pagination requires >10 decisions, so this needs more than the employer chapter's
  //     six jobs because each decision seat is one per (person, job). Salaries vary so the salary-band tile
  //     has real bands to count. ---
  const candidatePosting = ({ title, description, salary }: SeedPosting): JobPosting => ({
    schemaVersion: JOB_POSTING_VERSION,
    title,
    description,
    hiringOrganization: { name: ORG_NAME },
    employmentType: "FULL_TIME",
    jobLocation: "JP-04",
    baseSalary: { currency: "JPY", min: salary.min, max: salary.max, unit: "YEAR" },
    laborConditions: {
      placeOfWork: "Aoba Instrumentation headquarters, 1-1-1 Chuo, Aoba-ku, Sendai, Miyagi",
      placeOfWorkChangeScope: "Company offices in Sendai and Tokyo",
      workScopeChange: "Other duties assigned by the company",
      contractPeriod: { type: "indefinite" },
      probation: { exists: true, detail: "Three months under the same terms" },
      workingHours: { start: "09:00", end: "18:00", breakMinutes: 60, overtime: true },
      socialInsurance: ["health_insurance", "employees_pension"],
      smokingPolicy: { measures: "no_smoking_indoors" },
    },
  });
  const seedCandidateJob = async (
    { title, description, salary }: SeedPosting,
    publishedDaysAgo: number,
  ): Promise<string> => {
    const { jobId, version } = await createJobPosting(db, context, {
      posting: candidatePosting({ title, description, salary }),
    });
    await publishJobPosting(db, context, CANDIDATE_OR_ENGINE_VIEWER, {
      jobId,
      expectedVersion: version,
      actorToken: hoshino.subjectToken,
    });
    await db
      .update(jobs)
      .set({ publishedAt: daysAgo(publishedDaysAgo) })
      .where(eq(jobs.id, jobId));
    await saveJobPeople(db, context, {
      jobId,
      actorPersonId: null,
      people: {
        owners: [yuki.id],
        interviewers: [kotani.id],
      },
    });
    return jobId;
  };
  const dataJob = await seedCandidateJob(
    {
      title: "Data Platform Engineer",
      description:
        "Build pipelines to ingest and aggregate time series data from industrial instruments.",
      salary: { min: 6_500_000, max: 9_500_000 },
    },
    14,
  );
  const feJob = await seedCandidateJob(
    {
      title: "Frontend Engineer",
      description:
        "Design and build dashboards that help plant operators visualize instrument data.",
      salary: { min: 5_500_000, max: 8_000_000 },
    },
    10,
  );
  const qaJob = await seedCandidateJob(
    {
      title: "QA Engineer",
      description: "Design and automate tests for our instrumentation data platform.",
      salary: { min: 5_000_000, max: 7_500_000 },
    },
    12,
  );
  const infraJob = await seedCandidateJob(
    {
      title: "Infrastructure Engineer",
      description: "Design and operate hybrid infrastructure across our data center and the cloud.",
      salary: { min: 6_000_000, max: 8_500_000 },
    },
    18,
  );
  const corpItJob = await seedCandidateJob(
    {
      title: "Corporate IT",
      description: "Plan, deploy and operate internal systems to improve business processes.",
      salary: { min: 4_500_000, max: 6_500_000 },
    },
    16,
  );
  const writerJob = await seedCandidateJob(
    {
      title: "Technical Writer",
      description:
        "Write and maintain product documentation for our instrumentation data platform.",
      salary: { min: 4_500_000, max: 6_000_000 },
    },
    8,
  );
  const supportJob = await seedCandidateJob(
    {
      title: "Product Support",
      description:
        "Provide first- and second-line technical support for customers using the platform.",
      salary: { min: 5_000_000, max: 7_000_000 },
    },
    20,
  );
  const corpSeJob = await seedCandidateJob(
    {
      title: "Business Systems Engineer",
      description: "Maintain core business systems and help departments automate their workflows.",
      salary: { min: 5_000_000, max: 7_000_000 },
    },
    22,
  );
  const salesEngJob = await seedCandidateJob(
    {
      title: "Sales Engineer",
      description:
        "Prepare technical proposals and answer questions about the instrumentation data platform during sales meetings.",
      salary: { min: 6_000_000, max: 8_500_000 },
    },
    9,
  );
  const embeddedJob = await seedCandidateJob(
    {
      title: "Embedded Software Engineer",
      description:
        "Develop firmware for industrial instruments, including sensor controls and communication protocols.",
      salary: { min: 6_000_000, max: 9_000_000 },
    },
    25,
  );
  log("ten candidate-walk jobs published (search browse volume + decision fan-out)");

  // --- Candidacies: all four progress categories plus a completed item. Choke-point verbs write the domain
  //     state; arrival is backdated at INSERT and mutable working-state timestamps by follow-up UPDATE. ---
  const applyBackdated = async (
    jobId: string,
    appliedDaysAgo: number,
    to: Array<"screening_passed" | "interviewing" | "declined"> = [],
    waitingDaysAgo?: number,
    docDecision?: DocDecisionInput,
  ): Promise<string> => {
    const { candidacy } = await openSeededCandidacy(db, context, {
      personId: miura.id,
      subjectToken: miura.subjectToken,
      jobId,
      occurredAt: daysAgo(appliedDaysAgo),
    });
    for (const to_ of to) {
      await transitionCandidacy(db, staffRecordViewer(context), {
        candidacyId: candidacy.id,
        to: to_,
        actorToken: yuki.subjectToken,
        // The doc-stage recording rides only the document-decision arm.
        ...(docDecision !== undefined &&
          (to_ === "screening_passed" || to_ === "declined") && { docDecision }),
      });
    }
    await db
      .update(candidacies)
      .set({ stateChangedAt: daysAgo(waitingDaysAgo ?? appliedDaysAgo) })
      .where(eq(candidacies.id, candidacy.id));
    return candidacy.id;
  };

  // Completed item: PM applied 40 days ago → declined. This runs AFTER the employer chapter defined
  // the PM job's REQUIRED doc aspect, so the decline must answer it (the choke blocks an
  // answerless document-stage decision from every
  // caller, this seed included).
  await applyBackdated(pmJob, 40, ["declined"], 35, {
    aspectAnswers: [{ type: "choice", answer: "Pass" }, null, null],
    decidingNote: "Their main area of experience does not match the role.",
  });
  // Screening (application submitted/document screening): fresh application, no slots.
  await applyBackdated(corpSeJob, 2);
  // scheduling #1: QA — screening_passed + open future proposal (slot decision). The slot starts 1h INTO the
  // day+6 availability window seeded below, so the “choose from matching slots” positive arm is provable
  // (the CS/Infrastructure proposals stay outside every window — the honest “no matching slots”
  // arm).
  const qaCandidacy = await applyBackdated(qaJob, 9, ["screening_passed"], 5);
  await proposeInterviewSlot(db, context, {
    candidacyId: qaCandidacy,
    startsAt: new Date(daysFromNow(6).getTime() + 60 * 60 * 1000),
  });
  // scheduling #2: the existing CS candidacy (employer chapter, interviewing) gets an open future proposal too
  // (slot decision on a lived-in engagement).
  const [csCandidacy] = await db
    .select({ id: candidacies.id })
    .from(candidacies)
    .innerJoin(requisitions, eq(candidacies.requisitionId, requisitions.id))
    .where(
      and(
        eq(candidacies.organizationId, organizationId),
        eq(candidacies.personId, miura.id),
        eq(requisitions.jobId, csJob),
      ),
    )
    .limit(1);
  if (csCandidacy === undefined) {
    throw new Error("Miura's CS candidacy missing — employer seed drifted");
  }
  await proposeInterviewSlot(db, context, {
    candidacyId: csCandidacy.id,
    startsAt: daysFromNow(4),
  });
  // awaiting (interview completed/waiting for results): Infrastructure — confirmed slot moved into the past
  // (follow-up UPDATE on the mutable row) + a NEW open future proposal (slot decision #3 after the completed
  // interview).
  const infraCandidacy = await applyBackdated(
    infraJob,
    18,
    ["screening_passed", "interviewing"],
    7,
  );
  const infraDone = await proposeInterviewSlot(db, context, {
    candidacyId: infraCandidacy,
    startsAt: daysFromNow(1),
  });
  await respondToInterviewSlot(db, {
    personId: miura.id,
    slotId: infraDone.id,
    response: "accepted",
  });
  await confirmInterviewSlot(db, context, { slotId: infraDone.id, actorPersonId: yuki.id });
  await db
    .update(interviewSlots)
    .set({ startsAt: daysAgo(6), respondedAt: daysAgo(8) })
    .where(eq(interviewSlots.id, infraDone.id));
  await proposeInterviewSlot(db, context, {
    candidacyId: infraCandidacy,
    startsAt: daysFromNow(8),
  });
  // Meeting (scheduled interview): Product Support — confirmed FUTURE slot.
  const supportCandidacy = await applyBackdated(supportJob, 12, ["screening_passed"], 6);
  const supportSlot = await proposeInterviewSlot(db, context, {
    candidacyId: supportCandidacy,
    startsAt: daysFromNow(5),
  });
  await respondToInterviewSlot(db, {
    personId: miura.id,
    slotId: supportSlot.id,
    response: "accepted",
  });
  await confirmInterviewSlot(db, context, { slotId: supportSlot.id, actorPersonId: yuki.id });
  // Second interview: embedded engineering has a past confirmed slot with the full
  // recorded pair (employer advances, candidate continues) alongside a
  // future confirmed slot. The recorded result is what released the second
  // confirm (ADR-0122); the Infrastructure candidacy above stays the
  // result-unrecorded contrast. Board, room, and ledger all show a
  // second-round interview on real data.
  const embeddedCandidacy = await applyBackdated(
    embeddedJob,
    22,
    ["screening_passed", "interviewing"],
    9,
  );
  const embeddedDone = await proposeInterviewSlot(db, context, {
    candidacyId: embeddedCandidacy,
    startsAt: daysFromNow(1),
  });
  await respondToInterviewSlot(db, {
    personId: miura.id,
    slotId: embeddedDone.id,
    response: "accepted",
  });
  await confirmInterviewSlot(db, context, { slotId: embeddedDone.id, actorPersonId: yuki.id });
  await db
    .update(interviewSlots)
    .set({ startsAt: daysAgo(9), respondedAt: daysAgo(11) })
    .where(eq(interviewSlots.id, embeddedDone.id));
  await recordInterviewVerdict(db, context, {
    slotId: embeddedDone.id,
    verdict: "passed",
    actorToken: yuki.subjectToken,
  });
  await recordCandidateInterviewVerdict(db, {
    personId: miura.id,
    slotId: embeddedDone.id,
    verdict: "continue",
  });
  const embeddedSecond = await proposeInterviewSlot(db, context, {
    candidacyId: embeddedCandidacy,
    startsAt: daysFromNow(7),
  });
  await respondToInterviewSlot(db, {
    personId: miura.id,
    slotId: embeddedSecond.id,
    response: "accepted",
  });
  await confirmInterviewSlot(db, context, { slotId: embeddedSecond.id, actorPersonId: yuki.id });
  log(
    "candidacies seeded (four active categories, closed cases, three slot decisions and one confirmed second interview)",
  );

  // --- Scouts to Miura (job-topic chats with no strong verb of his: rooms to read and reply in, never a
  //     decision). The SRE thread from the employer chapter is the fifth. ---
  const conversationTo = async (
    jobId: string,
    jobTitle: string,
    sender: { id: string; subjectToken: string },
    days: number,
  ) => {
    // The same composition the employer chapter uses: the pair's ONE chat
    // (opened on the first job, turned to each later one) + opener + the
    // sender's job→person verb, out of the surviving chokes (ADR-0135).
    const existing = await findOpenThreadForPair(db, { organizationId, personId: miura.id });
    // The chat's employer seat is whoever opened the pair's one chat (today the
    // employer chapter's SRE scout, sent by Yuki) — a record of the opening.
    // The company's voice is the routing job's staff and the admins who can
    // see it, and Yuki owns every job the chat turns to, so the seat
    // speaks; the seat only carries the MESSAGE, and the job→person verbs
    // below stay the calling job's own staff.
    const { thread, speakerPersonId } =
      existing !== undefined
        ? await (async () => {
            await switchThreadTopic(db, {
              threadId: existing.id,
              topic: { kind: "job", ref: jobId },
            });
            const [seat] = await db
              .select({ personId: threadParticipants.personId })
              .from(threadParticipants)
              .where(
                and(
                  eq(threadParticipants.threadId, existing.id),
                  eq(threadParticipants.role, "employer"),
                ),
              )
              .limit(1);
            if (seat === undefined) {
              throw new Error(`thread ${existing.id} has no employer participant`);
            }
            return { thread: existing, speakerPersonId: seat.personId };
          })()
        : {
            thread: await openThread(db, {
              schemaVersion: OPEN_THREAD_INPUT_VERSION,
              organizationId: organizationId,
              subject: { kind: "job", ref: jobId },
              participants: [
                { personId: miura.id, role: "candidate" },
                { personId: sender.id, role: "employer" },
              ],
            }),
            speakerPersonId: sender.id,
          };
    const conversationMessage = await postMessage(
      db,
      {
        schemaVersion: POST_MESSAGE_INPUT_VERSION,
        threadId: thread.id,
        senderPersonId: speakerPersonId,
        body: `Hi Minato, we are the hiring team at Aoba Instrumentation. After reviewing your experience, we would love to discuss our ${jobTitle} role with you.`,
      },
      "employer",
    );
    await recordImpressions(db, context, [
      {
        viewerToken: sender.subjectToken,
        itemKind: "person",
        itemRef: miura.subjectToken,
        surface: "web:candidate-match",
        rank: 0,
        setHash: "seed-acceptance",
        rankerVersion: "seed",
        provenance: "observed",
        occurredAt: new Date(),
        context: { jobId },
      },
    ]);
    await recordInterest(db, context, {
      actorToken: sender.subjectToken,
      direction: "job_to_person",
      kind: "offered",
      personToken: miura.subjectToken,
      jobId,
    });
    // Date THIS scout only — the chat is shared with every earlier scout and the
    // employer chapter's agent round-trip.
    const sentAt = daysAgo(days);
    await db
      .update(messages)
      .set({ createdAt: sentAt })
      .where(eq(messages.id, conversationMessage.message.id));
    // The topic turned to this job when the scout was sent — except when this call
    // OPENED the chat: then `openThreadCore`'s posture holds (the first topic opens
    // at the thread's birth), and `threads.created_at`, the arrival system row, sits
    // one minute before the opener so the arrival cannot render after the
    // conversation it starts. A later turn of an existing chat leaves it alone.
    const openedAt = existing === undefined ? new Date(sentAt.getTime() - 60 * 1000) : sentAt;
    await db
      .update(threadTopics)
      .set({ openedAt })
      .where(and(eq(threadTopics.threadId, thread.id), eq(threadTopics.ref, jobId)));
    if (existing === undefined) {
      await db.update(threads).set({ createdAt: openedAt }).where(eq(threads.id, thread.id));
    }
    return thread.id;
  };
  await conversationTo(backendJob, "Backend Engineer", yuki, MIURA_CHAT_DAYS.backendScout);
  await conversationTo(dataJob, "Data Platform Engineer", yuki, MIURA_CHAT_DAYS.dataScout);
  await conversationTo(feJob, "Frontend Engineer", mashiba, MIURA_CHAT_DAYS.frontendScout);
  await conversationTo(salesEngJob, "Sales Engineer", hoshino, MIURA_CHAT_DAYS.salesEngScout);
  log("scout threads seeded (five jobs in one chat per pair, SRE thread in the employer chapter)");

  // --- The proposal seat: the company proposes terms independent of any job posting. The pair is formed
  //     by the scouts above, and the terms row says nothing about the terms themselves (the canon: a
  //     proposal compares and writes no terms). A refusal throws and fails the seed. ---
  await proposeJobs(db, context, {
    actorToken: yuki.subjectToken,
    personToken: miura.subjectToken,
    jobIds: [],
    terms: true,
    occurredAt: daysAgo(1),
  });
  log(
    `terms proposal seeded (one job-independent proposal at /decisions/proposal/${organizationId})`,
  );

  // --- Interest lanes on search: one one-sided `interested` state plus saved jobs. ---
  await recordInterest(db, context, {
    actorToken: miura.subjectToken,
    direction: "person_to_job",
    kind: "interested",
    personToken: miura.subjectToken,
    jobId: corpItJob,
    occurredAt: daysAgo(3),
  });
  await recordInterest(db, context, {
    actorToken: miura.subjectToken,
    direction: "person_to_job",
    kind: "saved",
    personToken: miura.subjectToken,
    jobId: writerJob,
    occurredAt: daysAgo(2),
  });
  await recordInterest(db, context, {
    actorToken: miura.subjectToken,
    direction: "person_to_job",
    kind: "saved",
    personToken: miura.subjectToken,
    jobId: qaJob,
    occurredAt: daysAgo(4),
  });
  log("interests seeded (interested×1 + saved×2)");

  // --- Import tray (three drafts, one conflict, plus one paste with nothing to review): drafts use the synchronous path (`drafted`, no worker job).
  //     The conflict matches `w1` by normalized company name + start month but has a different position. ---
  await createImportSources(db, {
    personId: miura.id,
    sources: [
      {
        kind: "url",
        ref: "https://profile.example.jp/minato-miura",
        label: "Public profile",
        draft: {
          fragment: {
            work: [
              {
                name: "Tohoku Cloud Services Inc.",
                position: "Site Reliability Engineer",
                startDate: "2021-04",
                current: true,
                summary: "Improved cloud reliability and designed the on-call rotation.",
                provenance: "provided",
              },
            ],
            certificates: [
              {
                name: "Applied Information Technology Engineer",
                date: "2020-06",
                issuer: "IPA",
                provenance: "provided",
              },
            ],
          },
          resolved: {},
        },
      },
      {
        kind: "file_json_resume",
        ref: "seed/miura-resume.json",
        label: "Resume file (resume.json)",
        draft: {
          fragment: {
            projects: [
              {
                name: "Monitoring migration",
                description:
                  "Planned a phased migration and led the inventory and transfer of existing alerts.",
                provenance: "provided",
              },
            ],
            education: [
              {
                institution: "Sendai College of Information Technology",
                area: "Network Technology",
                startDate: "2012-04",
                endDate: "2013-03",
                provenance: "provided",
              },
            ],
          },
          resolved: {},
        },
      },
      {
        kind: "url",
        ref: "https://tech-blog.example.jp/minato",
        label: "Engineering blog",
        draft: {
          fragment: {
            skills: [
              { name: "Prometheus", provenance: "provided" },
              { name: "Ansible", provenance: "provided" },
            ],
          },
          resolved: {},
        },
      },
      // The one row with something to hand over on any deployment: a paste's
      // body is served from Postgres, so the material cards have an answer
      // with or without an object store.
      {
        kind: "pasted_text",
        ref: "",
        label: "Work history summary",
        content:
          "Work history summary\nApril 2021–present, Tohoku Cloud Services Inc., Site Reliability Engineer. Improved cloud reliability and designed the on-call rotation.",
        draft: { fragment: {}, resolved: {} },
      },
    ],
  });
  log("import tray seeded (four drafts including one conflict and one paste)");

  // --- Real data for all four settings panels: availability / connections / protection. ---
  await addAvailabilitySlot(db, {
    personId: miura.id,
    startsAt: daysFromNow(3),
    endsAt: new Date(daysFromNow(3).getTime() + 2 * 60 * 60 * 1000),
    source: "manual",
  });
  await addAvailabilitySlot(db, {
    personId: miura.id,
    startsAt: daysFromNow(6),
    endsAt: new Date(daysFromNow(6).getTime() + 3 * 60 * 60 * 1000),
    source: "agent",
  });
  await addAvailabilitySlot(db, {
    personId: miura.id,
    startsAt: daysAgo(2),
    endsAt: new Date(daysAgo(2).getTime() + 2 * 60 * 60 * 1000),
    source: "manual",
  });
  // The candidate's own agent connects through the OAuth store, not
  // `api_credentials`: a Bearer `mw_sk_*` key is the employer face and binds
  // to STAFF, while the candidate face is a candidate-realm OAuth token
  // (ADR-0170). Reproduces what the consent flow leaves behind — client,
  // standing consent, and the token pair the panel actually reads (it lists
  // live connections, so a consent with no token would render nothing).
  const miuraAgentClientId = "acceptance-miura-agent";
  await db.insert(candidateAuthOauthClients).values({
    name: "Minato Miura's AI",
    clientId: miuraAgentClientId,
    redirectUris: ["http://localhost:5173/api/auth/oauth2/callback"],
    tokenEndpointAuthMethod: "none",
    applicationType: "web",
    grantTypes: ["authorization_code", "refresh_token"],
    responseTypes: ["code"],
    requirePKCE: true,
  });
  await db.insert(candidateAuthOauthConsents).values({
    clientId: miuraAgentClientId,
    userId: miuraAuthUserId,
    scopes: ["profile:read"],
  });
  await db.insert(candidateAuthOauthAccessTokens).values({
    // A fixed placeholder, not a minted secret, stored the way the plugin
    // stores one (SHA-256): this fixture targets a reset development
    // database and the panel never renders token material.
    token: hashOAuthToken("acceptance-miura-agent-access"),
    expiresAt: daysFromNow(30),
    clientId: miuraAgentClientId,
    userId: miuraAuthUserId,
    scopes: ["profile:read"],
  });
  // NOTE: no grantConsent here — consent rows are cross-organization only (grantee_is_own_organization refusal); in the
  // single-organization walkthrough the protection panel honestly states that intra-organization visibility is automatic.
  log("settings panels seeded (availability×3 / oauth connection×1)");

  // --- The matched candidate: a person in selection nowhere, whose one relation to the company is the
  //     card the engine draws. The profile is the scan's material (one current work entry at a company that
  //     is not this one, one education entry, a desired location the jobs share, a desired salary), the
  //     intent is actively_looking and the person is onboarded — the four facts `scanCandidateAgentPerson`
  //     needs to run at all. The ledger is then written by the production scan core, and the card by the
  //     real draw: both are the same verbs the worker's daily walk and the first read of a candidate face
  //     call, so the seed never writes `agent_activity_events` or `match_cards` itself. Every published job
  //     of the company enters the ledger with one `occurred_at`, so the job the draw picks is the
  //     engine's order (no stored ranking — the ledger's instant, then job id) and may differ between runs;
  //     the log names it and the owner sees the same pair among matched candidates. ---
  const matched = await createCandidateProfile(db, {
    identityEmail: MATCHED_EMAIL,
    resume: {
      schemaVersion: CANDIDATE_PROFILE_VERSION,
      basics: {
        name: MATCHED_NAME,
        summary:
          "I maintained internal systems for a manufacturer. I specialize in automating monitoring and documenting operating procedures.",
      },
      work: [
        {
          name: "Kitakami Precision Industries Inc.",
          position: "IT Operations Specialist",
          startDate: "2019-04",
          current: true,
          summary:
            "I maintain production management systems and internal networks. I automate monitoring and document incident response procedures.",
          provenance: "provided",
        },
      ],
      education: [
        {
          institution: "Iwate College of Technology",
          area: "Electrical and Computer Engineering",
          studyType: "Associate degree",
          startDate: "2014-04",
          endDate: "2019-03",
          provenance: "provided",
        },
      ],
      desiredSalaries: [{ currency: "JPY", min: 5_000_000, max: 7_000_000, unit: "YEAR" }],
      desiredLocations: ["JP-04"],
    },
  });
  await seedCandidateAuth(matched.personId, MATCHED_NAME, MATCHED_EMAIL);
  await saveIntent(db, {
    personId: matched.personId,
    intent: { mobility: "actively_looking" },
    expectedVersion: matched.version,
  });
  await markPersonOnboarded(db, { personId: matched.personId });
  const [matchedPerson] = await db
    .select({ id: persons.id, resume: persons.resume, onboardedAt: persons.onboardedAt })
    .from(persons)
    .where(eq(persons.id, matched.personId))
    .limit(1);
  if (matchedPerson === undefined) throw new Error("matched candidate row missing after creation");
  const scan = await scanCandidateAgentPerson(db, {
    person: matchedPerson,
    orgs: [{ id: organizationId }],
    excludedJobsByOrg: new Map(),
    now: new Date(),
  });
  if (!scan.running) {
    throw new Error(
      "matched candidate's agent is not running — the profile lost its material, desired location, intent or onboarding stamp",
    );
  }
  const round = await readOrDrawMatchRound(db, { personId: matched.personId });
  const drawn = round.cards[0];
  if (drawn === undefined || round.cards.length !== 1) {
    throw new Error(
      `matched candidate's first round drew ${round.cards.length} cards, expected exactly 1 (the reserve is empty or the round size changed)`,
    );
  }
  const drawnJobOwners = await db
    .select({ email: staffAuthUsers.email })
    .from(jobStaffAssignments)
    .innerJoin(staffAuthUsers, eq(staffAuthUsers.personId, jobStaffAssignments.personId))
    .where(
      and(
        eq(jobStaffAssignments.organizationId, organizationId),
        eq(jobStaffAssignments.jobId, drawn.jobId),
        eq(jobStaffAssignments.role, "owner"),
      ),
    )
    .orderBy(staffAuthUsers.email);
  if (drawnJobOwners.length === 0) {
    throw new Error(
      `drawn job "${drawn.jobTitle}" has no owner — every seeded job carries one, and the closing log names the owner to sign in as`,
    );
  }
  log(
    `matched candidate seeded (${MATCHED_NAME} — ledger ${scan.inserted} rows by the scan core, round 1 drew "${drawn.jobTitle}")`,
  );

  log("");
  log("=== candidate chapter complete ===");
  log(`sign in at /signin — password for every candidate account: ${CANDIDATE_PASSWORD}`);
  log(
    `  walking   : ${CANDIDATE_EMAIL} (Minato Miura — decisions: proposal ×1 / slot ×3 / continue ×2 / material ×4 / match ×5)`,
  );
  log(
    `  day1      : ${DAY1_EMAIL} (Hoshikawa, first day before onboarding to contrast empty states)`,
  );
  log(
    `  matched   : ${MATCHED_EMAIL} (${MATCHED_NAME} — matched jobs ×1: ${drawn.jobTitle} / employer matches for ${drawnJobOwners.map((row) => row.email).join(", ")})`,
  );
}

await main();

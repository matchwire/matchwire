import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { CANDIDATE_PROFILE_VERSION } from "@matchwire/schema";
import { and, eq, isNull, notExists, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { scanCandidateAgentPerson } from "../candidate-agent-scan";
import { getCandidateProposalForPerson, listCandidateDecisionsTop } from "../candidate-decisions";
import { listEmployerMatchedDecisions } from "../decision-queue";
import { passMatchCard, undoMatchCardAnswer } from "../interests";
import { listStandingMatchCards } from "../match-cards";
import { candidateProfileMaterialSql } from "../match-eligibility";
import { readOrDrawMatchRound } from "../match-round";
import {
  agentActivityEvents,
  agreements,
  candidateAuthUsers,
  impressions,
  jobStaffAssignments,
  jobs,
  matchCards,
  messages,
  notificationDeliveries,
  organizations,
  orgMemberships,
  persons,
  staffAuthAccounts,
  staffAuthUsers,
  threadParticipants,
  threads,
  threadTopics,
} from "../schema";
import { createTestDb, type TestDb, truncateAll } from "../testing/harness";

const here = dirname(fileURLToPath(import.meta.url));
const packageRoot = join(here, "..", "..");
const tsxBin = join(packageRoot, "node_modules", ".bin", "tsx");

let t: TestDb;

beforeAll(async () => {
  t = await createTestDb();
});
afterAll(async () => {
  await t.drop();
});

// Each describe empties the database itself: a suite whose tests read one
// shared run empties it once, the others before every test.

function runScript(script: string, args: string[], env: NodeJS.ProcessEnv = {}): string {
  return execFileSync(tsxBin, [join(packageRoot, "src", "scripts", script), ...args], {
    cwd: packageRoot,
    encoding: "utf8",
    env: { ...process.env, DATABASE_URL: t.url, ...env },
  });
}

describe("seed-org", () => {
  beforeEach(async () => {
    await truncateAll(t.db);
  });

  it("creates the dev organization with an explicit staff-2FA opt-out (require_staff_two_factor = false)", async () => {
    const name = `seed test org ${randomUUID().slice(0, 8)}`;
    const output = runScript("seed-org.ts", ["--name", name]);
    expect(output).toContain(`seeded organization "${name}"`);

    const [org] = await t.db
      .select()
      .from(organizations)
      .where(eq(organizations.name, name))
      .limit(1);
    expect(org?.requireStaffTwoFactor).toBe(false);
  });
});

function bootstrapFailureStderr(email: string) {
  let failure: unknown;
  try {
    runScript("bootstrap-admin.ts", ["--email", email]);
  } catch (error) {
    failure = error;
  }
  const stderr = String((failure as { stderr?: unknown } | undefined)?.stderr ?? "");
  return stderr;
}

describe("bootstrap-admin", () => {
  // Both tests start from one bootstrap on an empty database: the first reads
  // what it wrote, the second re-runs it and is refused. Neither writes, so
  // they share the run.
  describe("one bootstrap on an empty database", () => {
    let email: string;
    let output: string;
    beforeAll(async () => {
      await truncateAll(t.db);
      email = `bootstrap-${randomUUID().slice(0, 8)}@example.com`;
      output = runScript("bootstrap-admin.ts", ["--email", email]);
    });

    it("creates the org on the secure default (true) and prints the two-step TOTP onboarding line", async () => {
      // The org inherits the column default — bootstrap-admin never opts out.
      const [org] = await t.db.select().from(organizations).limit(1);
      expect(org?.requireStaffTwoFactor).toBe(true);
      const [staffUser] = await t.db
        .select()
        .from(staffAuthUsers)
        .where(eq(staffAuthUsers.email, email))
        .limit(1);
      expect(staffUser?.requirePasswordChange).toBe(true);

      // Operator guidance: first sign-in is password change THEN TOTP.
      expect(output).toContain("two-step onboarding");
      expect(output).toContain("register TOTP");
      expect(output).toContain("/org/onboarding");
    });

    it("refuses a re-bootstrap of an existing staff email with a non-zero exit and zero writes", async () => {
      const usersBefore = await t.db.select().from(staffAuthUsers);
      const accountsBefore = await t.db.select().from(staffAuthAccounts);

      const stderr = bootstrapFailureStderr(email);
      expect(stderr).toContain(`a staff account already exists for ${email}`);
      expect(stderr).toContain("never resets passwords");
      // Nothing written: user AND credential rows (password included) are
      // byte-identical to the first bootstrap's.
      expect(await t.db.select().from(staffAuthUsers)).toEqual(usersBefore);
      expect(await t.db.select().from(staffAuthAccounts)).toEqual(accountsBefore);
    });
  });

  it("with several organizations, requires an exact --org-name — no name lists the roster and exits 1", async () => {
    await truncateAll(t.db);
    await t.db.insert(organizations).values([{ name: "org A" }, { name: "org B" }]);
    const email = `bootstrap-${randomUUID().slice(0, 8)}@example.com`;

    const stderr = bootstrapFailureStderr(email);
    expect(stderr).toContain("--org-name");
    expect(stderr).toContain("org A");
    expect(stderr).toContain("org B");
    expect(await t.db.select().from(staffAuthUsers)).toHaveLength(0);

    // An exact name selects deterministically under coexistence.
    const output = runScript("bootstrap-admin.ts", ["--email", email, "--org-name", "org B"]);
    expect(output).toContain("staff account ready");
    const [staffUser] = await t.db
      .select()
      .from(staffAuthUsers)
      .where(eq(staffAuthUsers.email, email))
      .limit(1);
    const [orgB] = await t.db
      .select()
      .from(organizations)
      .where(eq(organizations.name, "org B"))
      .limit(1);
    expect(staffUser?.organizationId).toBe(orgB?.id);
  });
});

describe("seed-acceptance", () => {
  const seedRunTimeoutMs = 120_000;

  const miuraOpenThreads = async () =>
    await t.db
      .select({ id: threads.id })
      .from(threads)
      .innerJoin(threadParticipants, eq(threadParticipants.threadId, threads.id))
      .innerJoin(persons, eq(persons.id, threadParticipants.personId))
      .where(
        and(
          eq(persons.name, "Minato Miura"),
          eq(threadParticipants.role, "candidate"),
          isNull(threads.closedAt),
        ),
      );

  let output: string;
  beforeAll(async () => {
    await truncateAll(t.db);
    output = runScript("seed-acceptance.ts", []);
  }, seedRunTimeoutMs);

  it("completes both chapters on an empty database and lands every scout in the pair's ONE chat (AC1–AC3)", {
    timeout: seedRunTimeoutMs,
  }, async () => {
    // AC1: both chapter-complete markers, exit 0 (execFileSync throws otherwise).
    expect(output).toContain("=== acceptance seed complete ===");
    expect(output).toContain("=== candidate chapter complete ===");

    // AC2: the pair (organization, Miura) holds exactly one open chat ...
    const openThreads = await miuraOpenThreads();
    expect(openThreads).toHaveLength(1);
    const threadId = openThreads[0]!.id;
    // ... turned to all five scouted jobs (SRE from the employer chapter, then
    // backend / data / frontend / sales engineer from the candidate chapter) ...
    const topics = await t.db
      .select({ ref: threadTopics.ref })
      .from(threadTopics)
      .where(eq(threadTopics.threadId, threadId));
    expect(topics).toHaveLength(5);
    // ... with one employer seat, and every message sent from a seat in the chat.
    const participants = await t.db
      .select({ personId: threadParticipants.personId, role: threadParticipants.role })
      .from(threadParticipants)
      .where(eq(threadParticipants.threadId, threadId));
    expect(participants.filter((row) => row.role === "employer")).toHaveLength(1);
    const seated = new Set(participants.map((row) => row.personId));
    const senders = await t.db
      .selectDistinct({ senderPersonId: messages.senderPersonId })
      .from(messages)
      .where(eq(messages.threadId, threadId));
    expect(senders.length).toBeGreaterThan(0);
    for (const { senderPersonId } of senders) {
      expect(seated.has(senderPersonId)).toBe(true);
    }

    const unmaterialised = await t.db
      .select({ name: persons.name })
      .from(persons)
      .where(
        and(
          notExists(
            t.db
              .select({ one: sql`1` })
              .from(staffAuthUsers)
              .where(eq(staffAuthUsers.personId, persons.id)),
          ),
          sql`NOT ${candidateProfileMaterialSql(sql`${persons.resume}`)}`,
        ),
      );
    expect(new Set(unmaterialised.map((row) => row.name))).toEqual(new Set(["Mirai Hoshikawa"]));
  });

  it("dates Miura's folded chat as ONE story — opener, four scouts, agent round-trip, human question", {
    timeout: seedRunTimeoutMs,
  }, async () => {
    const openThreads = await miuraOpenThreads();
    expect(openThreads).toHaveLength(1);
    const threadId = openThreads[0]!.id;
    const DAY = 24 * 60 * 60 * 1000;
    // The seed reads `Date.now()` seconds before this line — rounding to whole
    // days absorbs that gap.
    const daysAgo = (at: Date) => Math.round((Date.now() - at.getTime()) / DAY);

    const rows = await t.db
      .select({
        origin: messages.origin,
        role: threadParticipants.role,
        createdAt: messages.createdAt,
      })
      .from(messages)
      .innerJoin(
        threadParticipants,
        and(
          eq(threadParticipants.threadId, messages.threadId),
          eq(threadParticipants.personId, messages.senderPersonId),
        ),
      )
      .where(eq(messages.threadId, threadId))
      .orderBy(messages.createdAt, messages.id);
    expect(rows.map((row) => `${row.origin}/${row.role}`)).toEqual([
      "human/employer",
      "human/employer",
      "human/employer",
      "human/employer",
      "human/employer",
      "agent/candidate",
      "agent/employer",
      "agent/candidate",
      "human/candidate",
    ]);
    for (let i = 1; i < rows.length; i += 1) {
      expect(rows[i]!.createdAt.getTime()).toBeGreaterThan(rows[i - 1]!.createdAt.getTime());
    }
    // AC2: one message per day, the SRE opener nine days back, Miura's own
    // question yesterday.
    expect(rows.map((row) => daysAgo(row.createdAt))).toEqual([9, 8, 7, 6, 5, 4, 3, 2, 1]);

    // AC3: the arrival row precedes the oldest message; the topics turn in
    // job order on the scout dates, and the current topic is the thread's
    // subject.
    const [thread] = await t.db
      .select({ createdAt: threads.createdAt, subjectRef: threads.subjectRef })
      .from(threads)
      .where(eq(threads.id, threadId));
    expect(thread!.createdAt.getTime()).toBeLessThan(rows[0]!.createdAt.getTime());
    const topics = await t.db
      .select({
        ref: threadTopics.ref,
        title: sql<string>`${jobs.posting}->>'title'`,
        openedAt: threadTopics.openedAt,
      })
      .from(threadTopics)
      .innerJoin(jobs, eq(jobs.id, threadTopics.ref))
      .where(eq(threadTopics.threadId, threadId))
      .orderBy(threadTopics.openedAt, threadTopics.id);
    expect(topics.map((topic) => topic.title)).toEqual([
      "SRE",
      "Backend Engineer",
      "Data Platform Engineer",
      "Frontend Engineer",
      "Sales Engineer",
    ]);
    expect(topics.map((topic) => daysAgo(topic.openedAt))).toEqual([9, 8, 7, 6, 5]);
    expect(topics.at(-1)!.ref).toBe(thread!.subjectRef);
  });

  it("stands ONE proposal of terms in Miura's decisions and leaves every other kind's count alone", {
    timeout: seedRunTimeoutMs,
  }, async () => {
    const [miura] = await t.db
      .select({ id: persons.id, subjectToken: persons.subjectToken })
      .from(persons)
      .where(eq(persons.name, "Minato Miura"));
    // The seed's world is ONE organization — a second one must fail here, not
    // pick a row by accident.
    const orgs = await t.db
      .select({ id: organizations.id, name: organizations.name })
      .from(organizations);
    expect(orgs).toHaveLength(1);
    const org = orgs[0];
    expect(miura).toBeDefined();

    // The terms row is the only agreement the seed writes, and it is born of
    // a proposal — read before the decision reads below.
    const agreementRows = await t.db
      .select({ id: agreements.id, origin: agreements.origin })
      .from(agreements);
    expect(agreementRows.map((row) => row.origin)).toEqual(["proposal"]);

    // The proposal reached Miura's notifications: `proposeJobs` publishes
    // best-effort, so a lost delivery would not fail the seed on its own.
    const arrivals = await t.db
      .select({ channel: notificationDeliveries.channel })
      .from(notificationDeliveries)
      .where(
        and(
          eq(notificationDeliveries.kind, "proposal_received"),
          eq(
            notificationDeliveries.dedupeKey,
            `proposal:${org!.id}:${miura!.subjectToken}:${agreementRows[0]!.id}`,
          ),
        ),
      );
    expect(arrivals.filter((row) => row.channel === "in_app")).toHaveLength(1);

    // The seat, by the seat page's own read: open, unanswered, under the
    // company's name — and the log hands the walker its URL.
    const seat = await getCandidateProposalForPerson(t.db, {
      personId: miura!.id,
      organizationId: org!.id,
    });
    expect(seat?.open).toBe(true);
    expect(seat?.terms.answer).toBeNull();
    expect(seat?.companyName).toBe(org!.name);
    expect(output).toContain(`/decisions/proposal/${org!.id}`);

    // The per-kind counts the chapter's description states, by the decisions
    // page's own read.
    const top = await listCandidateDecisionsTop(t.db, { personId: miura!.id });
    expect({
      proposal: top.proposal.totalCount,
      agreement: top.agreement.totalCount,
      slot: top.slot.totalCount,
      continue: top.continue.totalCount,
      material: top.material.totalCount,
      frame: top.frame.totalCount,
      fact: top.fact.totalCount,
      match: top.match.totalCount,
    }).toEqual({
      proposal: 1,
      agreement: 0,
      slot: 3,
      continue: 2,
      material: 4,
      frame: 0,
      fact: 0,
      match: 5,
    });
    expect(output).toContain("proposal ×1 / slot ×3 / continue ×2 / material ×4 / match ×5");
  });

  it("a second run over the seeded database is a no-op (AC4)", {
    timeout: seedRunTimeoutMs,
  }, async () => {
    const countOf = async (
      table:
        | typeof threads
        | typeof messages
        | typeof persons
        | typeof agreements
        | typeof matchCards
        | typeof agentActivityEvents
        | typeof impressions,
    ) => {
      const [row] = await t.db.select({ n: sql<number>`count(*)::int` }).from(table);
      return row?.n;
    };
    const snapshot = async () => ({
      threads: await countOf(threads),
      messages: await countOf(messages),
      persons: await countOf(persons),
      agreements: await countOf(agreements),
      // The matched candidate's rows are written by the scan core and the
      // draw, both inside the chapter's guard: a second run re-draws nothing.
      matchCards: await countOf(matchCards),
      agentActivityEvents: await countOf(agentActivityEvents),
      impressions: await countOf(impressions),
    });
    const before = await snapshot();
    expect(before.matchCards).toBe(1);

    const second = runScript("seed-acceptance.ts", []);
    expect(second).toContain("candidate chapter already seeded (no-op)");
    expect(await snapshot()).toEqual(before);
  });

  it("stands ONE engine-drawn match card for the matched candidate — ledger by the scan core, the pair on the owner's side, pass → undo walkable — and leaves Miura's cards and ledger empty", {
    timeout: seedRunTimeoutMs,
  }, async () => {
    const [org] = await t.db.select({ id: organizations.id }).from(organizations);
    const context = { organizationId: org!.id };
    const [kasai] = await t.db
      .select({
        id: persons.id,
        subjectToken: persons.subjectToken,
        resume: persons.resume,
        onboardedAt: persons.onboardedAt,
      })
      .from(persons)
      .where(eq(persons.name, "Saku Kasai"));
    expect(kasai).toBeDefined();

    // AC1: one standing card, the first round's first draw, and the decisions
    // page reads it as the engine's origin — never a proposal-origin card.
    const standing = await listStandingMatchCards(t.db, { personId: kasai!.id });
    expect(standing.map((card) => [card.round, card.position])).toEqual([[1, 0]]);
    const card = standing[0]!;
    const top = await listCandidateDecisionsTop(t.db, { personId: kasai!.id });
    expect(top.match.totalCount).toBe(1);
    expect(top.match.entries[0]?.origin).toBe("round");
    expect(output).toContain(
      `matched   : kasai@example.com (Saku Kasai — matched jobs ×1: ${card.jobTitle}`,
    );

    // AC2: the ledger is the production scan's output — every published job
    // considered and frame-matched once — and the same scan, called again
    // with the same arguments, has nothing left to write.
    const [published] = await t.db
      .select({ n: sql<number>`count(*)::int` })
      .from(jobs)
      .where(and(eq(jobs.organizationId, org!.id), sql`${jobs.publishedAt} IS NOT NULL`));
    const ledgerByKind = await t.db
      .select({ kind: agentActivityEvents.kind, n: sql<number>`count(*)::int` })
      .from(agentActivityEvents)
      .where(eq(agentActivityEvents.personToken, kasai!.subjectToken))
      .groupBy(agentActivityEvents.kind);
    expect(Object.fromEntries(ledgerByKind.map((row) => [row.kind, row.n]))).toEqual({
      considered: published!.n,
      frame_matched: published!.n,
    });
    expect(published!.n).toBeGreaterThan(1);
    await expect(
      scanCandidateAgentPerson(t.db, {
        person: { id: kasai!.id, resume: kasai!.resume, onboardedAt: kasai!.onboardedAt },
        orgs: [{ id: org!.id }],
        excludedJobsByOrg: new Map(),
        now: new Date(),
      }),
    ).resolves.toEqual({ running: true, inserted: 0 });

    // AC3: the draw's exposure row and the note-draft job it enqueued.
    const exposures = await t.db
      .select({ itemRef: impressions.itemRef })
      .from(impressions)
      .where(
        and(
          eq(impressions.viewerToken, kasai!.subjectToken),
          eq(impressions.surface, "decisions:match-round"),
        ),
      );
    expect(exposures.map((row) => row.itemRef)).toEqual([card.jobId]);
    const drafts = await t.db.execute(
      sql`SELECT count(*)::int AS n FROM graphile_worker.jobs WHERE key = ${`agent:match_note_draft:${kasai!.id}`}`,
    );
    expect((drafts.rows[0] as { n: number }).n).toBe(1);

    // AC4: the drawn job's owners see the same pair among matched candidates as
    // the engine's origin, next to the search-origin rows the employer
    // chapter already stands (Yuki 3, Mashiba 1) — and the log names them.
    const owners = await t.db
      .select({ personId: jobStaffAssignments.personId, email: staffAuthUsers.email })
      .from(jobStaffAssignments)
      .innerJoin(staffAuthUsers, eq(staffAuthUsers.personId, jobStaffAssignments.personId))
      .where(and(eq(jobStaffAssignments.jobId, card.jobId), eq(jobStaffAssignments.role, "owner")));
    expect(owners.length).toBeGreaterThan(0);
    for (const owner of owners) {
      const matched = await listEmployerMatchedDecisions(t.db, context, {
        personId: owner.personId,
        limit: 50,
      });
      const engineOrigin = matched.entries.filter((entry) => entry.origin.kind === "matched");
      expect(engineOrigin.map((entry) => entry.ref)).toEqual([card.id]);
      expect(output).toContain(owner.email);
    }
    const searchOriginCount = async (email: string) => {
      const [staff] = await t.db
        .select({ personId: staffAuthUsers.personId })
        .from(staffAuthUsers)
        .where(eq(staffAuthUsers.email, email));
      const matched = await listEmployerMatchedDecisions(t.db, context, {
        personId: staff!.personId,
        limit: 50,
      });
      return matched.entries.filter((entry) => entry.origin.kind === "expressed_interest").length;
    };
    expect(await searchOriginCount("yuki@aoba-keiso.example.jp")).toBe(3);
    expect(await searchOriginCount("mashiba@aoba-keiso.example.jp")).toBe(1);

    const [miura] = await t.db
      .select({ id: persons.id, subjectToken: persons.subjectToken })
      .from(persons)
      .where(eq(persons.name, "Minato Miura"));
    expect(await t.db.select().from(matchCards).where(eq(matchCards.personId, miura!.id))).toEqual(
      [],
    );
    expect(
      await t.db
        .select()
        .from(agentActivityEvents)
        .where(eq(agentActivityEvents.personToken, miura!.subjectToken)),
    ).toEqual([]);

    // AC5: the engine-origin card's own path. A pass closes round 1; the next
    // read reports it and draws round 2; the undo reopens the passed card, so
    // two cards stand.
    await expect(passMatchCard(t.db, { personId: kasai!.id, jobId: card.jobId })).resolves.toEqual({
      cardFolded: true,
      proposalPassed: false,
      passedAt: expect.any(Date),
    });
    const second = await readOrDrawMatchRound(t.db, { personId: kasai!.id });
    expect(second.note).toEqual({ answered: 1, drawn: 1 });
    expect(second.cards.map((row) => row.round)).toEqual([2]);
    expect(second.cards[0]!.jobId).not.toBe(card.jobId);
    await expect(
      undoMatchCardAnswer(t.db, { actorToken: kasai!.subjectToken, jobId: card.jobId }),
    ).resolves.toEqual({ undone: "passed" });
    const reopened = await listStandingMatchCards(t.db, { personId: kasai!.id });
    expect(reopened.map((row) => row.round).sort()).toEqual([1, 2]);
  });
});

/**
 * `seed-dev-dataset` called the product's write chokes without ever
 * booting the edition, so the first posting it published died on "Edition
 * state has not been initialized" — for seven weeks, because no test ran the
 * script. The tests spawn the entry package.json runs, against their own
 * `DATABASE_URL`.
 *
 * The dataset is synthetic and written into the test's own temp directory.
 * The real one holds crawled third-party listings and never enters this
 * repository; nothing below is copied from it.
 */
describe("seed-dev-dataset", () => {
  const seedRunTimeoutMs = 120_000;
  const ORG_NAME = "Synthetic Trading";

  const posting = (title: string) => ({
    title,
    description: "Synthetic job written by the integration test.",
    hiringOrganization: { name: ORG_NAME },
    employmentType: "FULL_TIME",
    jobLocation: "JP-13",
    baseSalary: { currency: "JPY", min: 5_000_000, max: 7_000_000, unit: "YEAR" },
    laborConditions: {
      placeOfWork: "1-1-1 Fictional Town, Chiyoda, Tokyo",
      placeOfWorkChangeScope: "Company-designated offices",
      workScopeChange: "Duties assigned by the company",
      contractPeriod: { type: "indefinite" },
      probation: { exists: false },
      workingHours: { start: "09:00", end: "18:00", breakMinutes: 60, overtime: false },
      socialInsurance: ["health_insurance", "employees_pension"],
      smokingPolicy: { measures: "no_smoking_indoors" },
    },
  });
  const dataset = {
    passwords: { candidate: "synthetic-candidate-pw", staff: "synthetic-staff-pw" },
    companies: [
      {
        slug: "synthetic-shoji",
        name: ORG_NAME,
        staff: { name: "Hana Test", email: "recruiter@example.com", role: "admin" },
        profile: { intro: "Fictional company for integration testing." },
        jobs: [
          { posting: posting("Synthetic published job"), publishedDaysAgo: 3 },
          { posting: posting("Synthetic draft job"), publishedDaysAgo: null },
        ],
      },
    ],
    candidates: [
      {
        name: "Taro Test",
        email: "candidate@example.com",
        resume: { basics: { name: "Taro Test" } },
        desiredOccupations: [],
        timeZone: "Asia/Tokyo",
        onboarded: true,
      },
    ],
  };

  let dir: string;
  let datasetPath: string;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "mw-seed-dev-dataset-"));
    datasetPath = join(dir, "dataset.json");
    writeFileSync(datasetPath, JSON.stringify(dataset));
  });
  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  beforeEach(async () => {
    await truncateAll(t.db);
  });

  const counts = async () => {
    const [row] = await t.db
      .select({
        organizations: sql<number>`(select count(*)::int from ${organizations})`,
        jobs: sql<number>`(select count(*)::int from ${jobs})`,
        published: sql<number>`(select count(*)::int from ${jobs} where ${jobs.publishedAt} is not null)`,
        candidateUsers: sql<number>`(select count(*)::int from ${candidateAuthUsers})`,
      })
      .from(sql`(select 1) as one`);
    return row;
  };

  it("publishes on an empty database, and a second run without --reset adds nothing", {
    timeout: seedRunTimeoutMs,
  }, async () => {
    // Community boot, whatever the developer's shell exports (empty reads as unset).
    const community = { MW_EE_MODULE: "" };
    const output = runScript(
      "seed-dev-dataset.ts",
      ["--dataset", datasetPath, "--reset"],
      community,
    );
    expect(output).toContain(
      "employers: 1 organizations, 1 staff accounts, 1 published postings, 1 drafts",
    );
    expect(output).toContain("candidates: 1 accounts");
    const first = await counts();
    expect(first).toEqual({ organizations: 1, jobs: 2, published: 1, candidateUsers: 1 });

    runScript("seed-dev-dataset.ts", ["--dataset", datasetPath], community);
    expect(await counts()).toEqual(first);
  });

  it("makes the staff contact a member when a person with that email already stands without a membership", {
    timeout: seedRunTimeoutMs,
  }, async () => {
    // The state a candidate sign-up with the recruiter's email leaves behind:
    // the person, no membership in any organization, no staff login.
    const staffEmail = "recruiter@example.com";
    const [person] = await t.db
      .insert(persons)
      .values({
        name: "Hana Test",
        email: staffEmail,
        resume: {
          schemaVersion: CANDIDATE_PROFILE_VERSION,
          basics: { name: "Hana Test" },
        },
      })
      .returning({ id: persons.id });

    runScript("seed-dev-dataset.ts", ["--dataset", datasetPath], { MW_EE_MODULE: "" });

    const memberships = await t.db
      .select({ personId: orgMemberships.personId, organization: organizations.name })
      .from(orgMemberships)
      .innerJoin(organizations, eq(organizations.id, orgMemberships.organizationId));
    expect(memberships).toEqual([{ personId: person?.id, organization: ORG_NAME }]);
    expect(await t.db.select({ email: staffAuthUsers.email }).from(staffAuthUsers)).toEqual([
      { email: staffEmail },
    ]);
  });

  it("an edition that cannot boot stops the run before --reset touches a row", {
    timeout: seedRunTimeoutMs,
  }, async () => {
    await t.db.insert(organizations).values({ name: "reset must not reach this" });

    let failure: unknown;
    try {
      runScript("seed-dev-dataset.ts", ["--dataset", datasetPath, "--reset"], {
        MW_EE_MODULE: "@matchwire/no-such-edition-module",
      });
    } catch (error) {
      failure = error;
    }
    const failed = failure as { status?: unknown; stderr?: unknown } | undefined;
    expect(failed?.status).toBe(1);
    expect(String(failed?.stderr)).toContain("MW_EE_MODULE is set but its module could not be");
    expect(await t.db.select({ name: organizations.name }).from(organizations)).toEqual([
      { name: "reset must not reach this" },
    ]);
  });
});

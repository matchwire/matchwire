import { createHash } from "node:crypto";
import {
  staffRecordViewer,
  addCandidateRefusal,
  countMatchExclusions,
  deletePerson,
  grantConsent,
  impressions,
  jobVersions,
  jobs,
  lapseMatchDeclinesForProfileChange,
  organizations,
  orgMemberships,
  persons,
  profileVersions,
  readForwardRankings,
  readReverseStandings,
  registerMatchDeclineCore,
  revokeCandidateRefusal,
  renameOrganization,
  transitionCandidacy,
  withTransaction,
  recordInterest,
} from "@matchwire/db";
import {
  createTestDb,
  first,
  setRecruitmentForTest,
  STOPPED_STATES,
  type TestDb,
  truncateAll,
  openCandidacyForTest,
} from "@matchwire/db/testing";
import {
  type CandidateProfile,
  candidateProfileSchema,
  type JobPosting,
  jobPostingSchema,
  matchExplanationCaptureSchema,
  matchExplanationSchema,
  matchExplanationToCapture,
  matchProposalSchema,
  stripIntentFields,
  CANDIDATE_PROFILE_VERSION,
  JOB_POSTING_VERSION,
} from "@matchwire/schema";
import { asc, eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { resetBm25CapabilityCache } from "./bm25-capability";
import {
  ANONYMOUS_MATCH_RATIONALE,
  harmonicMean,
  MATCH_RANKER_VERSION,
  type MatchJobsForPersonInput,
  matchJobsForPerson,
  matchPersonsForJob,
  normalizeMatchScore,
  passthroughCombine,
  RECIPROCAL_REVERSE_FLOOR,
} from "./match";
import { type MatchOwner, recomputeMatchesForOwner } from "./match-precompute";
import { reindexJob, reindexPerson } from "./reindex";
import { identityReranker, type Reranker } from "./rerank";
import { precomputeAllForTest } from "./testing/precompute-all";

/**
 * Exercises the bidirectional content-based matching engine against a real
 * database, with a deterministic, keyless embedding seam and real BM25: the
 * fixtures are indexed through the real reindex, their forward rankings
 * computed through the real precompute (`warm`), and served from the stored
 * rows (ADR-0072).
 */

const SKILL_VERBATIM = "React/Next.js, TypeScript";
const SUMMARY_VERBATIM = "Builds resilient services.";
const VIEWER = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";

function resume(): CandidateProfile {
  return candidateProfileSchema.parse({
    schemaVersion: CANDIDATE_PROFILE_VERSION,
    basics: { name: "Aiko Tanaka", label: "Backend Developer", summary: SUMMARY_VERBATIM },
    work: [{ name: "Acme", position: "Developer", summary: "Owned the billing pipeline." }],
    skills: [{ name: SKILL_VERBATIM }],
    // The location and the intention satisfy eligibility without changing the indexed text.
    desiredLocations: ["JP"],
    mobility: "open_to_move",
    openToWork: true,
  });
}

/** Shares the person's skills and summary text verbatim (dense + BM25 evidence). */
function matchedPosting(): JobPosting {
  return jobPostingSchema.parse({
    schemaVersion: JOB_POSTING_VERSION,
    title: "Frontend Craftsperson",
    description: SUMMARY_VERBATIM,
    hiringOrganization: { name: "matchwire" },
    skills: [SKILL_VERBATIM],
  });
}

/** Token- and axis-disjoint from the person's chunks. */
function disjointPosting(): JobPosting {
  return jobPostingSchema.parse({
    schemaVersion: JOB_POSTING_VERSION,
    title: "Mainframe Operator",
    description: "Maintain the nightly batch window.",
    hiringOrganization: { name: "legacyco" },
    skills: ["COBOL"],
  });
}

/** Deterministic unit vector on a text-derived axis (identical text → aligned). */
function embeddingFor(text: string): number[] {
  let hash = 0;
  for (const char of text) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  const vector = new Array<number>(1536).fill(0);
  vector[hash % 1536] = 1;
  return vector;
}

/** A fake embedding seam recording every call's texts. */
function fakeEmbedder() {
  const calls: string[][] = [];
  const embed = async (texts: string[]): Promise<number[][]> => {
    calls.push(texts);
    return texts.map(embeddingFor);
  };
  return { embed, calls };
}

/** Rerank seam double: reverses the candidate order (worst-first). */
const reversingReranker: Reranker = {
  rerank(_query, candidates, topN) {
    const limit = topN ?? candidates.length;
    return Promise.resolve(
      candidates
        .slice(0, limit)
        .reverse()
        .map((candidate, index) => ({ id: candidate.id, score: 1 / (index + 1) })),
    );
  },
};

let t: TestDb;
let organizationId: string;

beforeAll(async () => {
  t = await createTestDb();
});
afterAll(async () => {
  await t.drop();
});
beforeEach(async () => {
  await truncateAll(t.db);
  organizationId = first(
    await t.db.insert(organizations).values({ name: "organization" }).returning(),
  ).id;
});

async function seedPerson(doc: CandidateProfile) {
  const person = first(
    await t.db
      .insert(persons)
      .values({ name: doc.basics.name ?? "", resume: doc })
      .returning(),
  );
  await reindexPerson(t.db, { personId: person.id }, fakeEmbedder());
  // This suite asserts the engine's mechanics, not the disclosure fold
  // (ADR-0200, its own describe below): open every seeded person to the
  // organization so full documents ride the proposals under test.
  await grantConsent(t.db, {
    personId: person.id,
    actorPersonId: person.id,
    granteeOrganizationId: organizationId,
    level: "full",
  });
  return person;
}

async function seedJob(doc: JobPosting, organization = organizationId) {
  const job = first(
    await t.db
      .insert(jobs)
      .values({
        organizationId: organization,
        title: doc.title,
        posting: doc,
        // Only published postings are matching-visible.
        publishedAt: new Date(),
      })
      .returning(),
  );
  await reindexJob(t.db, { organizationId: organization, jobId: job.id }, fakeEmbedder());
  return job;
}

async function storedImpressions() {
  return await t.db.select().from(impressions).orderBy(asc(impressions.rank));
}

/**
 * Warm every seeded owner's stored ranking through the real precompute engine
 * — the serve reads `match_rankings` (ADR-0072), so a fixture is seeded, then
 * warmed, then served. Called after the LAST seed / version insert a test
 * relies on; live predicates (publication, eligibility, exclusions) need no
 * re-warm, a NEW counterpart does.
 */
async function warm() {
  await precomputeAllForTest(t.db);
}

/**
 * Warm ONLY the named owners' stored rankings. The reverse evidence of a pair
 * is the COUNTERPART's own stored table, so leaving a counterpart un-warmed is
 * how a test builds "no reverse evidence" (the floor, `windowed: false`).
 */
async function warmOnly(owners: readonly MatchOwner[]) {
  for (const owner of owners) await recomputeMatchesForOwner(t.db, owner);
}

describe("matchJobsForPerson (fresh match)", () => {
  it("returns ≤ limit schema-valid proposals sorted desc by score, with the current employer name", async () => {
    const person = await seedPerson(resume());
    const matched = await seedJob(matchedPosting());
    await seedJob(disjointPosting());

    await warm();
    await renameOrganization(t.db, { organizationId }, { name: "River Works" });
    const proposals = await matchJobsForPerson(t.db, null, {
      personId: person.id,
      viewerToken: VIEWER,
    });

    expect(proposals.length).toBeGreaterThan(0);
    expect(proposals.length).toBeLessThanOrEqual(10);
    for (const proposal of proposals) {
      expect(matchProposalSchema.parse(proposal)).toEqual(proposal);
      expect(proposal.candidate).toEqual(resume());
      // Every returned proposal carries a schema-valid explanation.
      const explanation = proposal.explanation;
      expect(explanation).toBeDefined();
      if (explanation === undefined) continue;
      expect(matchExplanationSchema.parse(explanation)).toEqual(explanation);
      expect(explanation.formatVersion).toBe(2);
      expect(explanation.retrievers).toEqual(["dense", "bm25"]);
      expect(explanation.fusedScore).toBeGreaterThan(0);
      // v2: every returned proposal carries its two-sided evidence and the
      // executed-stage list; the score IS the combined score.
      expect(explanation.reciprocal).toBeDefined();
      expect(explanation.stages).toEqual([]);
      expect(explanation.reciprocal?.combined).toBe(proposal.score);
      const weights = explanation.sections.map((section) => section.weight);
      expect([...weights].sort((a, b) => b - a)).toEqual(weights);
    }
    const scores = proposals.map((proposal) => proposal.score);
    expect([...scores].sort((a, b) => b - a)).toEqual(scores);
    expect(proposals[0]?.job).toEqual({
      ...matchedPosting(),
      hiringOrganization: { name: "River Works" },
    });
    // Each proposal names its counterpart: itemRef IS the logged item_ref (the job's id).
    expect(proposals[0]?.itemRef).toBe(matched.id);
    const rows = await storedImpressions();
    expect(rows.map((row) => row.itemRef)).toEqual(proposals.map((proposal) => proposal.itemRef));
  });
});

describe("the side-job delivery arm (ADR-0165)", () => {
  it("a non-openToWork person is served only side-job-accepting postings; an openToWork person keeps the full lens", async () => {
    const resting = await seedPerson(
      candidateProfileSchema.parse({
        ...resume(),
        basics: { ...resume().basics, name: "Resting Sidejobber" },
        mobility: "not_looking",
        openToWork: false,
        sideJobDesire: "open",
      }),
    );
    const seeking = await seedPerson(
      candidateProfileSchema.parse({
        ...resume(),
        basics: { ...resume().basics, name: "Active Seeker" },
        mobility: "actively_looking",
        openToWork: true,
      }),
    );
    // Both postings share the person's content, so retrieval ranks both —
    // the delivery arm alone decides the difference.
    const accepting = await seedJob(
      jobPostingSchema.parse({
        ...matchedPosting(),
        title: "Side-job friendly",
        sideJobAcceptance: { available: true },
      }),
    );
    const fullTimeOnly = await seedJob(
      jobPostingSchema.parse({ ...matchedPosting(), title: "Full-time only" }),
    );

    await warm();
    const restingLens = await matchJobsForPerson(t.db, null, {
      personId: resting.id,
      viewerToken: VIEWER,
    });
    expect(restingLens.map((proposal) => proposal.itemRef)).toEqual([accepting.id]);
    // The drop is silent and precedes the impressions write: only the
    // returned proposal is logged (logged = shown, ADR-0072).
    const loggedForResting = await storedImpressions();
    expect(loggedForResting.map((row) => row.itemRef)).toEqual([accepting.id]);

    const seekingLens = await matchJobsForPerson(t.db, null, {
      personId: seeking.id,
      viewerToken: VIEWER,
    });
    expect(new Set(seekingLens.map((proposal) => proposal.itemRef))).toEqual(
      new Set([accepting.id, fullTimeOnly.id]),
    );
  });

  it("an undeclared-intent person keeps the FULL lens — the arm keys on the declared side-job-only combination alone", async () => {
    const undeclared = await seedPerson(stripIntentFields(resume()));
    const notOpen = await seedPerson(
      candidateProfileSchema.parse({
        ...resume(),
        basics: { ...resume().basics, name: "Resting Not Open" },
        mobility: "not_looking",
        openToWork: false,
        sideJobDesire: "not_open",
      }),
    );
    const fullTimeOnly = await seedJob(
      jobPostingSchema.parse({ ...matchedPosting(), title: "Full-time only" }),
    );

    await warm();
    for (const person of [undeclared, notOpen]) {
      const lens = await matchJobsForPerson(t.db, null, {
        personId: person.id,
        viewerToken: VIEWER,
      });
      expect(
        lens.map((proposal) => proposal.itemRef),
        person.name,
      ).toEqual([fullTimeOnly.id]);
    }
  });

  it("a disclosed no ({available: false}) and an undeclared posting are both outside the resting lens", async () => {
    const resting = await seedPerson(
      candidateProfileSchema.parse({
        ...resume(),
        basics: { ...resume().basics, name: "Resting Sidejobber" },
        mobility: "not_looking",
        openToWork: false,
        sideJobDesire: "open",
      }),
    );
    await seedJob(
      jobPostingSchema.parse({
        ...matchedPosting(),
        title: "Disclosed no",
        sideJobAcceptance: { available: false },
      }),
    );
    await seedJob(jobPostingSchema.parse({ ...matchedPosting(), title: "Undeclared" }));

    await warm();
    const lens = await matchJobsForPerson(t.db, null, {
      personId: resting.id,
      viewerToken: VIEWER,
    });
    expect(lens).toEqual([]);
    expect(await storedImpressions()).toEqual([]);
  });
});

describe("bidirectional mirror", () => {
  it("matchPersonsForJob on the same corpus returns the person for a returned job", async () => {
    const person = await seedPerson(resume());
    const job = await seedJob(matchedPosting());

    await warm();
    const proposals = await matchPersonsForJob(
      t.db,
      { organizationId },
      {
        jobId: job.id,
        viewerToken: VIEWER,
      },
    );

    expect(proposals[0]?.candidate).toEqual(stripIntentFields(resume()));
    expect(proposals[0]?.job).toEqual(matchedPosting());
    // The mirror direction explains itself with the same properties.
    for (const proposal of proposals) {
      const explanation = proposal.explanation;
      expect(explanation).toBeDefined();
      if (explanation === undefined) continue;
      expect(matchExplanationSchema.parse(explanation)).toEqual(explanation);
      expect(explanation.formatVersion).toBe(2);
      expect(explanation.retrievers).toEqual(["dense", "bm25"]);
      expect(explanation.fusedScore).toBeGreaterThan(0);
      expect(explanation.reciprocal?.combined).toBe(proposal.score);
      const weights = explanation.sections.map((section) => section.weight);
      expect([...weights].sort((a, b) => b - a)).toEqual(weights);
    }
    // Shown persons are exposed and logged by subject_token, never persons.id
    // — on the proposal's itemRef exactly as in the impressions log.
    expect(proposals[0]?.itemRef).toBe(person.subjectToken);
    expect(proposals[0]?.itemRef).not.toBe(person.id);
    const rows = await storedImpressions();
    expect(rows).toHaveLength(proposals.length);
    expect(rows[0]?.itemKind).toBe("person");
    expect(rows[0]?.itemRef).toBe(person.subjectToken);
    expect(rows[0]?.itemRef).not.toBe(person.id);
  });
});

describe("matchPersonsForJob exclusions", () => {
  it("excludeClosedOrgMembers drops a closed member (nothing logged) and readmits them on openToWork", async () => {
    // Open to side work alone: in matching, with openToWork false.
    const member = await seedPerson(
      candidateProfileSchema.parse({
        ...resume(),
        mobility: "not_looking",
        openToWork: false,
        sideJobDesire: "open",
      }),
    );
    await t.db
      .insert(orgMemberships)
      .values({ organizationId: organizationId, personId: member.id, role: "member" });
    const job = await seedJob(matchedPosting());

    await warm();
    const excluded = await matchPersonsForJob(
      t.db,
      { organizationId },
      {
        jobId: job.id,
        viewerToken: VIEWER,
        excludeClosedOrgMembers: true,
      },
    );
    expect(excluded).toEqual([]);
    expect(await storedImpressions()).toHaveLength(0);

    // openToWork readmits — the predicate reads persons.resume live, no
    // reindex required (ADR-0091 staff-as-candidate).
    await t.db
      .update(persons)
      .set({
        resume: resume(),
      })
      .where(eq(persons.id, member.id));
    const readmitted = await matchPersonsForJob(
      t.db,
      { organizationId },
      {
        jobId: job.id,
        viewerToken: VIEWER,
        excludeClosedOrgMembers: true,
      },
    );
    expect(readmitted.map((proposal) => proposal.itemRef)).toEqual([member.subjectToken]);
  });

  it("excludePersonId drops exactly that person and the logged set stays the returned set; a non-UUID refuses before any read or log", async () => {
    const person = await seedPerson(resume());
    const job = await seedJob(matchedPosting());

    await warm();
    const excluded = await matchPersonsForJob(
      t.db,
      { organizationId },
      {
        jobId: job.id,
        viewerToken: VIEWER,
        excludePersonId: person.id,
      },
    );
    expect(excluded).toEqual([]);
    expect(await storedImpressions()).toHaveLength(0);

    await expect(
      matchPersonsForJob(
        t.db,
        { organizationId },
        {
          jobId: job.id,
          viewerToken: VIEWER,
          excludePersonId: "not-a-uuid",
        },
      ),
    ).rejects.toBeInstanceOf(RangeError);
    expect(await storedImpressions()).toHaveLength(0);

    // Without the exclusion inputs the person still matches (control).
    const control = await matchPersonsForJob(
      t.db,
      { organizationId },
      {
        jobId: job.id,
        viewerToken: VIEWER,
      },
    );
    expect(control.map((proposal) => proposal.itemRef)).toEqual([person.subjectToken]);
  });
});

/** A sibling of {@link matchedPosting} under a distinct title — same evidence text, so both rank for the person. */
function siblingPosting(title: string): JobPosting {
  return jobPostingSchema.parse({ ...matchedPosting(), title });
}

describe("a job's matching leaves out a person outside matching (ADR-0165)", () => {
  it("not looking, not chosen, and applied to another job drop before the impressions write; open to side work alone and actively looking stay", async () => {
    const seedIntent = async (
      name: string,
      intent: Pick<CandidateProfile, "mobility" | "sideJobDesire" | "openToWork">,
    ) =>
      await seedPerson(
        candidateProfileSchema.parse({
          ...stripIntentFields(resume()),
          basics: { ...resume().basics, name },
          ...intent,
        }),
      );
    const notLooking = await seedIntent("Not Looking", {
      mobility: "not_looking",
      sideJobDesire: "not_open",
    });
    const notChosen = await seedIntent("Not Chosen", {});
    const applied = await seedIntent("Applied Elsewhere", { mobility: "not_looking" });
    const sideWork = await seedIntent("Side Work Only", {
      mobility: "not_looking",
      sideJobDesire: "open",
    });
    const looking = await seedIntent("Looking", {
      mobility: "actively_looking",
      openToWork: true,
    });
    // The job says nothing about side work: the person open to it alone stays.
    const job = await seedJob(matchedPosting());
    const otherJob = await seedJob(disjointPosting());
    await recordInterest(
      t.db,
      { organizationId },
      {
        actorToken: applied.subjectToken,
        direction: "person_to_job",
        kind: "interested",
        personToken: applied.subjectToken,
        jobId: otherJob.id,
      },
    );
    await warm();

    const serve = async () =>
      (
        await matchPersonsForJob(
          t.db,
          { organizationId },
          { jobId: job.id, viewerToken: VIEWER, limit: 50 },
        )
      )
        .map((proposal) => proposal.itemRef)
        .sort();
    const stay = [sideWork.subjectToken, looking.subjectToken].sort();
    expect(await serve()).toEqual(stay);
    expect((await storedImpressions()).map((row) => row.itemRef).sort()).toEqual(stay);

    // Read at the call: choosing an intention brings the person back with no new ranking.
    await t.db.update(persons).set({ resume: resume() }).where(eq(persons.id, notChosen.id));
    expect(await serve()).toEqual([...stay, notChosen.subjectToken].sort());
    expect((await storedImpressions()).map((row) => row.itemRef)).not.toContain(
      notLooking.subjectToken,
    );
  });
});

describe("limits active engine matches to one per organization and candidate by default", () => {
  it("an ACTIVE candidacy on another job drops the person from that organization's other serve (nothing logged); the seat's own job still returns them", async () => {
    const person = await seedPerson(resume());
    const jobA = await seedJob(siblingPosting("Job A"));
    const jobB = await seedJob(siblingPosting("Job B"));
    const applied = await openCandidacyForTest(t.db, { personId: person.id, jobId: jobB.id });
    await transitionCandidacy(t.db, staffRecordViewer({ organizationId }), {
      candidacyId: applied.candidacy.id,
      to: "interviewing",
    });

    // Default inputs — the rule has no caller arm and fires on its own.
    await warm();
    const otherServe = await matchPersonsForJob(
      t.db,
      { organizationId },
      { jobId: jobA.id, viewerToken: VIEWER },
    );
    expect(otherServe).toEqual([]);
    // Dropped BEFORE the impressions write: shown = returned = logged.
    expect(await storedImpressions()).toHaveLength(0);

    // The seat's own job is the one match — never self-excluded.
    const ownServe = await matchPersonsForJob(
      t.db,
      { organizationId },
      { jobId: jobB.id, viewerToken: VIEWER },
    );
    expect(ownServe.map((proposal) => proposal.itemRef)).toEqual([person.subjectToken]);
    expect((await storedImpressions()).map((row) => row.itemRef)).toEqual([person.subjectToken]);
  });

  it("every terminal transition releases the block immediately: declined, withdrawn, and converted each re-admit on the next serve", async () => {
    const person = await seedPerson(resume());
    const jobA = await seedJob(siblingPosting("Job A"));
    const jobB = await seedJob(siblingPosting("Job B"));

    await warm();
    for (const terminal of ["declined", "withdrawn", "converted"] as const) {
      const applied = await openCandidacyForTest(t.db, { personId: person.id, jobId: jobB.id });
      const blocked = await matchPersonsForJob(
        t.db,
        { organizationId },
        { jobId: jobA.id, viewerToken: VIEWER },
      );
      expect(blocked, `${terminal}: blocked while active`).toEqual([]);

      if (terminal === "converted") {
        // Only an accepted candidacy can move to `converted`.
        await transitionCandidacy(t.db, staffRecordViewer({ organizationId }), {
          candidacyId: applied.candidacy.id,
          to: "accepted",
        });
      }
      await transitionCandidacy(t.db, staffRecordViewer({ organizationId }), {
        candidacyId: applied.candidacy.id,
        to: terminal,
      });

      const released = await matchPersonsForJob(
        t.db,
        { organizationId },
        { jobId: jobA.id, viewerToken: VIEWER },
      );
      expect(
        released.map((proposal) => proposal.itemRef),
        `${terminal}: released`,
      ).toEqual([person.subjectToken]);
      // Iteration isolation; the next loop's fresh apply is legal after any
      // terminal (a regression is a terminal plus a new candidacy).
      await t.db.execute(sql`TRUNCATE impressions`);
    }
  });

  it("matchJobsForPerson mirrors: the candidacy organization's OTHER job drops (nothing logged for it) while the seat's own job returns", async () => {
    const person = await seedPerson(resume());
    const jobA = await seedJob(siblingPosting("Job A"));
    const jobB = await seedJob(siblingPosting("Job B"));
    await openCandidacyForTest(t.db, { personId: person.id, jobId: jobB.id });

    await warm();
    const proposals = await matchJobsForPerson(t.db, null, {
      personId: person.id,
      viewerToken: VIEWER,
    });

    const refs = proposals.map((proposal) => proposal.itemRef);
    expect(refs).toEqual([jobB.id]);
    expect(refs).not.toContain(jobA.id);
    // shown = returned = logged, and the dropped job has no row.
    expect((await storedImpressions()).map((row) => row.itemRef)).toEqual([jobB.id]);

    // The rule keys on each COUNTERPART job's own employer, not on the
    // session's anchor: in the one cross-employer lane the candidate sees,
    // jobA stays out (its employer holds the active seat elsewhere) while
    // the seat itself and a third party's posting both come back.
    const otherOrg = first(
      await t.db.insert(organizations).values({ name: "other organization" }).returning(),
    ).id;
    const foreignJob = await seedJob(siblingPosting("Foreign Job"), otherOrg);
    await warm();
    const foreignServe = await matchJobsForPerson(t.db, null, {
      personId: person.id,
      viewerToken: VIEWER,
    });
    const foreignRefs = foreignServe.map((proposal) => proposal.itemRef);
    expect([...foreignRefs].sort()).toEqual([foreignJob.id, jobB.id].sort());
    expect(foreignRefs).not.toContain(jobA.id);
  });
});

describe("refusals block both directions while declines block only employer searches (ADR-0137)", () => {
  it("an active refusal drops the pair from BOTH directions before the impressions write; revoke re-admits", async () => {
    const person = await seedPerson(resume());
    const job = await seedJob(matchedPosting());
    const refusal = await addCandidateRefusal(t.db, {
      personId: person.id,
      refusedOrgId: organizationId,
    });

    await warm();
    expect(
      await matchPersonsForJob(t.db, { organizationId }, { jobId: job.id, viewerToken: VIEWER }),
    ).toEqual([]);
    expect(
      await matchJobsForPerson(t.db, null, {
        personId: person.id,
        viewerToken: VIEWER,
      }),
    ).toEqual([]);
    // Dropped BEFORE the impressions write in both directions — a refused
    // pair is indistinguishable from content that never matched.
    expect(await storedImpressions()).toHaveLength(0);

    await revokeCandidateRefusal(t.db, {
      personId: person.id,
      refusalId: refusal.id,
    });
    const readmitted = await matchPersonsForJob(
      t.db,
      { organizationId },
      {
        jobId: job.id,
        viewerToken: VIEWER,
      },
    );
    expect(readmitted.map((proposal) => proposal.itemRef)).toEqual([person.subjectToken]);
  });

  it("name-only refusals with null refused_org_id block nothing until binding (ADR-0203 ruling 2)", async () => {
    const person = await seedPerson(resume());
    const job = await seedJob(matchedPosting());
    // A twin org shares the name, so the typed add certainly matches TWO
    // registrations and stays unbound — the strongest name-only shape: the
    // person's words even spell this very org's official name.
    await t.db.insert(organizations).values({ name: "organization" });
    const nameOnly = await addCandidateRefusal(t.db, {
      personId: person.id,
      companyName: "organization",
    });
    expect(nameOnly.refusedOrgId).toBeNull();

    await warm();
    // Both directions still propose the pair — an unbound row is words, not
    // a block.
    expect(
      (
        await matchPersonsForJob(t.db, { organizationId }, { jobId: job.id, viewerToken: VIEWER })
      ).map((proposal) => proposal.itemRef),
    ).toEqual([person.subjectToken]);
    expect(
      (await matchJobsForPerson(t.db, null, { personId: person.id, viewerToken: VIEWER })).map(
        (proposal) => proposal.itemRef,
      ),
    ).toEqual([job.id]);
  });

  it("company_unfit withholds the person from ALL the org's serves (job→persons) while the candidate-facing direction stays ungated", async () => {
    const person = await seedPerson(resume());
    const jobA = await seedJob(siblingPosting("Job A"));
    const jobB = await seedJob(siblingPosting("Job B"));
    await withTransaction(t.db, (tx) =>
      registerMatchDeclineCore(
        tx,
        { organizationId },
        {
          personId: person.id,
          seat: { kind: "job", jobId: jobA.id },
          kind: "company_unfit",
          note: "Culture fit concern",
        },
      ),
    );

    await warm();
    for (const job of [jobA, jobB]) {
      expect(
        await matchPersonsForJob(
          t.db,
          { organizationId },
          {
            jobId: job.id,
            viewerToken: VIEWER,
          },
        ),
        `job ${job.title} must not serve the declined person`,
      ).toEqual([]);
    }
    expect(await storedImpressions()).toHaveLength(0);

    // The DIRECTION ASYMMETRY (ADR-0137's core): the candidate still sees
    // the org's jobs — a vanishing job would be the one observation channel
    // for the decline.
    const candidateServe = await matchJobsForPerson(t.db, null, {
      personId: person.id,
      viewerToken: VIEWER,
    });
    expect(candidateServe.map((proposal) => proposal.itemRef).sort()).toEqual(
      [jobA.id, jobB.id].sort(),
    );
  });

  it("requirements_unmet withholds the declined job only, and the pair re-enters after a content-change lapse", async () => {
    const person = await seedPerson(resume());
    const jobA = await seedJob(siblingPosting("Job A"));
    const jobB = await seedJob(siblingPosting("Job B"));
    await withTransaction(t.db, (tx) =>
      registerMatchDeclineCore(
        tx,
        { organizationId },
        {
          personId: person.id,
          seat: { kind: "job", jobId: jobA.id },
          kind: "requirements_unmet",
        },
      ),
    );

    await warm();
    expect(
      await matchPersonsForJob(t.db, { organizationId }, { jobId: jobA.id, viewerToken: VIEWER }),
    ).toEqual([]);
    const otherSeat = await matchPersonsForJob(
      t.db,
      { organizationId },
      {
        jobId: jobB.id,
        viewerToken: VIEWER,
      },
    );
    expect(otherSeat.map((proposal) => proposal.itemRef)).toEqual([person.subjectToken]);

    // The write-time lapse (here driven directly through the core the
    // content chokes call) re-admits on the very next serve.
    await withTransaction(t.db, (tx) => lapseMatchDeclinesForProfileChange(tx, person.id));
    const readmitted = await matchPersonsForJob(
      t.db,
      { organizationId },
      {
        jobId: jobA.id,
        viewerToken: VIEWER,
      },
    );
    expect(readmitted.map((proposal) => proposal.itemRef)).toEqual([person.subjectToken]);
  });

  it("timing_not_now suppresses only while now() < resume_at — the date arriving re-admits with no timer", async () => {
    const person = await seedPerson(resume());
    const job = await seedJob(matchedPosting());
    await withTransaction(t.db, (tx) =>
      registerMatchDeclineCore(
        tx,
        { organizationId },
        {
          personId: person.id,
          seat: { kind: "job", jobId: job.id },
          kind: "timing_not_now",
          resumeAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
        },
      ),
    );
    await warm();
    expect(
      await matchPersonsForJob(t.db, { organizationId }, { jobId: job.id, viewerToken: VIEWER }),
    ).toEqual([]);

    // A fresh registration whose date already passed (supersedes the first):
    // the serve-time comparison alone re-admits — the row is still active.
    await withTransaction(t.db, (tx) =>
      registerMatchDeclineCore(
        tx,
        { organizationId },
        {
          personId: person.id,
          seat: { kind: "job", jobId: job.id },
          kind: "timing_not_now",
          resumeAt: new Date(Date.now() - 1000),
        },
      ),
    );
    const readmitted = await matchPersonsForJob(
      t.db,
      { organizationId },
      {
        jobId: job.id,
        viewerToken: VIEWER,
      },
    );
    expect(readmitted.map((proposal) => proposal.itemRef)).toEqual([person.subjectToken]);
  });

  it("both gates are organization-keyed: another organization's serves are unaffected", async () => {
    const person = await seedPerson(resume());
    const job = await seedJob(matchedPosting());
    const otherOrg = first(
      await t.db.insert(organizations).values({ name: "other organization" }).returning(),
    ).id;
    const foreignJob = await seedJob(siblingPosting("Foreign Job"), otherOrg);
    await withTransaction(t.db, (tx) =>
      registerMatchDeclineCore(
        tx,
        { organizationId },
        {
          personId: person.id,
          seat: { kind: "job", jobId: job.id },
          kind: "company_unfit",
          note: "Internal decision",
        },
      ),
    );
    await addCandidateRefusal(t.db, {
      personId: person.id,
      refusedOrgId: organizationId,
    });

    await warm();
    const foreignServe = await matchPersonsForJob(
      t.db,
      { organizationId: otherOrg },
      {
        jobId: foreignJob.id,
        viewerToken: VIEWER,
      },
    );
    expect(foreignServe.map((proposal) => proposal.itemRef)).toEqual([person.subjectToken]);
    // The candidate direction is ONE cross-employer lane, so this also pins
    // that the refusal gate keys on each counterpart job's own employer: the
    // refused organization's posting drops out of the same list that carries
    // the third party's.
    const foreignJobs = await matchJobsForPerson(t.db, null, {
      personId: person.id,
      viewerToken: VIEWER,
    });
    expect(foreignJobs.map((proposal) => proposal.itemRef)).toEqual([foreignJob.id]);
    expect(foreignJobs.map((proposal) => proposal.itemRef)).not.toContain(job.id);
  });
});

describe("new matches in either direction require structured material", () => {
  // Headline + self-introduction only, sharing the matched posting's summary
  // verbatim: the person HAS chunks and ranks on content, so an empty result
  // is evidence about the GATE, never about missing retrieval evidence (the
  // rejected "let missing chunks do it" alternative would pass a basics-only
  // profile through its headline chunk).
  const headlineSummaryOnly = () =>
    candidateProfileSchema.parse({
      schemaVersion: CANDIDATE_PROFILE_VERSION,
      basics: { name: "Headline Only", label: "Backend Developer", summary: SUMMARY_VERBATIM },
      mobility: "open_to_move",
      openToWork: true,
    });

  it("job searches exclude and count no_profile_material before impressions while returning candidates with one structured entry", async () => {
    await seedPerson(headlineSummaryOnly());
    const structured = await seedPerson(
      candidateProfileSchema.parse({
        schemaVersion: CANDIDATE_PROFILE_VERSION,
        basics: { name: "One Structured", summary: SUMMARY_VERBATIM },
        // Matching requires at least one work or education entry.
        work: [{ name: "Acme", position: "Developer", summary: "Owned the billing pipeline." }],
        skills: [{ name: SKILL_VERBATIM }],
        desiredLocations: ["JP"],
        mobility: "open_to_move",
        openToWork: true,
      }),
    );
    const job = await seedJob(matchedPosting());
    await warm();

    const proposals = await matchPersonsForJob(
      t.db,
      { organizationId },
      { jobId: job.id, viewerToken: VIEWER },
    );
    // Only the structured person is served; the gated one is dropped at the
    // counterpart load, BEFORE the impressions write.
    expect(proposals.map((proposal) => proposal.itemRef)).toEqual([structured.subjectToken]);
    expect((await storedImpressions()).map((row) => row.itemRef)).toEqual([
      structured.subjectToken,
    ]);
    const counts = await countMatchExclusions(
      t.db,
      { organizationId },
      { personId: null },
      { jobId: job.id },
    );
    expect(counts.no_profile_material).toBe(1);
  });

  it("candidate searches return empty without errors or impressions until one structured entry restores eligibility on read", async () => {
    const person = await seedPerson(headlineSummaryOnly());
    const job = await seedJob(matchedPosting());
    await warm();

    expect(
      await matchJobsForPerson(t.db, null, { personId: person.id, viewerToken: VIEWER }),
    ).toEqual([]);
    expect(await storedImpressions()).toHaveLength(0);

    await t.db
      .update(persons)
      .set({
        resume: candidateProfileSchema.parse({
          ...headlineSummaryOnly(),
          // Matching requires at least one work or education entry.
          work: [{ name: "Acme", position: "Developer", summary: "Owned the billing pipeline." }],
          skills: [{ name: SKILL_VERBATIM }],
          // The location satisfies eligibility without changing the indexed text.
          desiredLocations: ["JP"],
        }),
      })
      .where(eq(persons.id, person.id));
    const readmitted = await matchJobsForPerson(t.db, null, {
      personId: person.id,
      viewerToken: VIEWER,
    });
    expect(readmitted.map((proposal) => proposal.itemRef)).toEqual([job.id]);
  });
});

describe("certain current-employer matches exclude both directions at evaluation time", () => {
  // Two people expose an unaliased subquery that compares a row to itself. The text matches so
  // only the employer exclusion can remove it.
  const currentlyEmployed = () =>
    candidateProfileSchema.parse({
      schemaVersion: CANDIDATE_PROFILE_VERSION,
      basics: { name: "Has Employer", summary: SUMMARY_VERBATIM },
      work: [{ name: "organization", position: "Developer", startDate: "2020-04", current: true }],
      skills: [{ name: SKILL_VERBATIM }],
      desiredLocations: ["JP"],
      mobility: "open_to_move",
      openToWork: true,
    });

  it("employer searches exclude current employees before impressions without writing rows and retain employees of other companies (AC1)", async () => {
    await seedPerson(currentlyEmployed());
    const elsewhere = await seedPerson(resume());
    const job = await seedJob(matchedPosting());
    await warm();

    const proposals = await matchPersonsForJob(
      t.db,
      { organizationId },
      { jobId: job.id, viewerToken: VIEWER },
    );
    expect(proposals.map((proposal) => proposal.itemRef)).toEqual([elsewhere.subjectToken]);
    expect((await storedImpressions()).map((row) => row.itemRef)).toEqual([elsewhere.subjectToken]);
    // Uncounted like the refusal (silent by design), and no stored row: the
    // derivation is the resume itself.
    const counts = await countMatchExclusions(
      t.db,
      { organizationId },
      { personId: null },
      { jobId: job.id },
    );
    expect(Object.values(counts).reduce((sum, n) => sum + n, 0)).toBe(0);
  });
});

describe("new matching in either direction requires preferred locations", () => {
  // Structured material present and sharing the matched posting's text
  // verbatim: the person HAS chunks and ranks on content, so an empty result
  // is evidence about the LOCATIONS gate, never about material or retrieval.
  const materialNoLocations = () =>
    candidateProfileSchema.parse({
      schemaVersion: CANDIDATE_PROFILE_VERSION,
      basics: { name: "Missing Location", summary: SUMMARY_VERBATIM },
      // Matching requires at least one work or education entry.
      work: [{ name: "Acme", position: "Developer", summary: "Owned the billing pipeline." }],
      skills: [{ name: SKILL_VERBATIM }],
      mobility: "open_to_move",
      openToWork: true,
    });

  it("employer searches count no_desired_locations before impressions and return candidates with one location", async () => {
    await seedPerson(materialNoLocations());
    const withLocations = await seedPerson(
      candidateProfileSchema.parse({
        ...materialNoLocations(),
        basics: { name: "One Location", summary: SUMMARY_VERBATIM },
        desiredLocations: ["JP-13"],
      }),
    );
    const job = await seedJob(matchedPosting());
    await warm();

    const proposals = await matchPersonsForJob(
      t.db,
      { organizationId },
      { jobId: job.id, viewerToken: VIEWER },
    );
    // Only the located person is served; the gated one is dropped at the
    // counterpart load, BEFORE the impressions write (the seam gate).
    expect(proposals.map((proposal) => proposal.itemRef)).toEqual([withLocations.subjectToken]);
    expect((await storedImpressions()).map((row) => row.itemRef)).toEqual([
      withLocations.subjectToken,
    ]);
    const counts = await countMatchExclusions(
      t.db,
      { organizationId },
      { personId: null },
      { jobId: job.id },
    );
    expect(counts.no_desired_locations).toBe(1);
    expect(counts.no_profile_material).toBe(0);
  });

  it("candidate searches skip rankings and impressions until one location restores eligibility on read", async () => {
    const person = await seedPerson(materialNoLocations());
    const job = await seedJob(matchedPosting());
    await warm();

    expect(
      await matchJobsForPerson(t.db, null, { personId: person.id, viewerToken: VIEWER }),
    ).toEqual([]);
    expect(await storedImpressions()).toHaveLength(0);

    // Read-time derivation only: no stored flag, no migration — one desired
    // location flips the verdict on the next serve.
    await t.db
      .update(persons)
      .set({
        resume: candidateProfileSchema.parse({
          ...materialNoLocations(),
          desiredLocations: ["JP-13"],
        }),
      })
      .where(eq(persons.id, person.id));
    const readmitted = await matchJobsForPerson(t.db, null, {
      personId: person.id,
      viewerToken: VIEWER,
    });
    expect(readmitted.map((proposal) => proposal.itemRef)).toEqual([job.id]);
  });
});

describe("education-only candidates remain discoverable after admission", () => {
  // Copy the education text into the posting so both retrieval methods can find it.
  const EDUCATION_VERBATIM = "Umegaoka Institute of Technology / Computer Science / Bachelor";

  it("shared education vocabulary retrieves a candidate with only a name and one education entry and records an impression", async () => {
    const person = await seedPerson(
      candidateProfileSchema.parse({
        schemaVersion: CANDIDATE_PROFILE_VERSION,
        basics: { name: "Education Only" },
        desiredLocations: ["JP"],
        mobility: "open_to_move",
        openToWork: true,
        education: [
          {
            institution: "Umegaoka Institute of Technology",
            area: "Computer Science",
            studyType: "Bachelor",
          },
        ],
      }),
    );
    const job = await seedJob(
      jobPostingSchema.parse({
        schemaVersion: JOB_POSTING_VERSION,
        title: "Research Engineer",
        description: EDUCATION_VERBATIM,
        hiringOrganization: { name: "matchwire" },
      }),
    );
    await warm();

    const proposals = await matchPersonsForJob(
      t.db,
      { organizationId },
      { jobId: job.id, viewerToken: VIEWER },
    );

    expect(proposals.map((proposal) => proposal.itemRef)).toEqual([person.subjectToken]);
    expect((await storedImpressions()).map((row) => row.itemRef)).toEqual([person.subjectToken]);
  });
});

describe("zero embedding calls", () => {
  it("never calls the embed seam when the source owner has stored chunks", async () => {
    const person = await seedPerson(resume());
    await seedJob(matchedPosting());
    const { embed, calls } = fakeEmbedder();

    await warm();
    await matchJobsForPerson(
      t.db,
      null,
      { personId: person.id, viewerToken: VIEWER },
      {
        embed,
      },
    );

    expect(calls).toHaveLength(0);
  });
});

describe("the market is the whole install — a person's forward serve spans every employer (ADR-0070)", () => {
  it("returns and logs BOTH employers' published postings for one candidate", async () => {
    const person = await seedPerson(resume());
    const anchorJob = await seedJob(matchedPosting());
    const otherOrg = first(
      await t.db.insert(organizations).values({ name: "other organization" }).returning(),
    ).id;
    const foreignJob = await seedJob(siblingPosting("Foreign Job"), otherOrg);

    await warm();
    const proposals = await matchJobsForPerson(t.db, null, {
      personId: person.id,
      viewerToken: VIEWER,
    });

    // The person's own read takes no organization, so nothing narrows the
    // market to one employer.
    expect([...proposals.map((proposal) => proposal.itemRef)].sort()).toEqual(
      [anchorJob.id, foreignJob.id].sort(),
    );
    const refs = (await storedImpressions()).map((row) => row.itemRef);
    expect([...refs].sort()).toEqual([anchorJob.id, foreignJob.id].sort());
  });

  it("pins the foreign posting's own latest job version — the pin follows the returned set, not the context", async () => {
    const person = await seedPerson(resume());
    const otherOrg = first(
      await t.db.insert(organizations).values({ name: "other organization" }).returning(),
    ).id;
    const foreignJob = await seedJob(siblingPosting("Foreign Job"), otherOrg);
    await t.db
      .insert(jobVersions)
      .values({
        organizationId: otherOrg,
        jobId: foreignJob.id,
        version: 3,
        posting: siblingPosting("Foreign Job"),
      })
      .returning();

    await warm();
    const proposals = await matchJobsForPerson(t.db, null, {
      personId: person.id,
      viewerToken: VIEWER,
    });

    const foreign = proposals.find((proposal) => proposal.itemRef === foreignJob.id);
    expect(foreign?.explanation?.jobVersion).toBe(3);
    expect(() => matchExplanationSchema.parse(foreign?.explanation)).not.toThrow();
  });

  it("published_at stays the ONLY visibility fact: another employer's unpublished posting never returns nor logs", async () => {
    const person = await seedPerson(resume());
    const visible = await seedJob(matchedPosting());
    const otherOrg = first(
      await t.db.insert(organizations).values({ name: "other organization" }).returning(),
    ).id;
    // Indexed, then unpublished: chunks still present, so retrieval can rank
    // it — the live publication filter is what keeps it invisible.
    const foreignDraft = await seedJob(siblingPosting("Foreign Draft"), otherOrg);
    await t.db.update(jobs).set({ publishedAt: null }).where(eq(jobs.id, foreignDraft.id));

    await warm();
    const proposals = await matchJobsForPerson(t.db, null, {
      personId: person.id,
      viewerToken: VIEWER,
    });

    expect(proposals.map((proposal) => proposal.itemRef)).toEqual([visible.id]);
    expect((await storedImpressions()).map((row) => row.itemRef)).toEqual([visible.id]);
  });

  it("the employer face is unchanged: another organization's job id serves nothing and logs nothing", async () => {
    await seedPerson(resume());
    const otherOrg = first(
      await t.db.insert(organizations).values({ name: "other organization" }).returning(),
    ).id;
    const foreignJob = await seedJob(matchedPosting(), otherOrg);

    // A job posting belongs to its employer, so the source read stays keyed
    // to the serving organization — the same indistinguishable empty answer.
    await warm();
    const proposals = await matchPersonsForJob(
      t.db,
      { organizationId },
      { jobId: foreignJob.id, viewerToken: VIEWER },
    );

    expect(proposals).toEqual([]);
    expect(await storedImpressions()).toHaveLength(0);
  });
});

describe("missing / erased owner", () => {
  it("unknown person id → [] without throwing, zero impressions", async () => {
    await seedJob(matchedPosting());
    await warm();
    const proposals = await matchJobsForPerson(t.db, null, {
      personId: crypto.randomUUID(),
      viewerToken: VIEWER,
    });
    expect(proposals).toEqual([]);
    expect(await storedImpressions()).toHaveLength(0);
  });

  it("erased person → [] without throwing, zero impressions", async () => {
    const person = await seedPerson(resume());
    await seedJob(matchedPosting());
    await warm();
    await deletePerson(t.db, person.id);

    const proposals = await matchJobsForPerson(t.db, null, {
      personId: person.id,
      viewerToken: VIEWER,
    });
    expect(proposals).toEqual([]);
    expect(await storedImpressions()).toHaveLength(0);
  });

  it("person with zero chunks → [] without throwing, zero impressions", async () => {
    const doc = resume();
    const person = first(
      await t.db
        .insert(persons)
        .values({ name: doc.basics.name ?? "", resume: doc })
        .returning(),
    );
    await seedJob(matchedPosting());

    await warm();
    const proposals = await matchJobsForPerson(t.db, null, {
      personId: person.id,
      viewerToken: VIEWER,
    });
    expect(proposals).toEqual([]);
    expect(await storedImpressions()).toHaveLength(0);
  });
});

describe("impressions truthfulness", () => {
  it("writes exactly one correct row per RETURNED proposal; beyond-limit candidates get none", async () => {
    const person = await seedPerson(resume());
    await seedJob(matchedPosting());
    await seedJob(disjointPosting());
    await seedJob(
      jobPostingSchema.parse({
        schemaVersion: JOB_POSTING_VERSION,
        title: "Data Wrangler",
        description: "Wrangle the data lake.",
        hiringOrganization: { name: "thirdco" },
        skills: ["Spark"],
      }),
    );

    await warm();
    const proposals = await matchJobsForPerson(t.db, null, {
      personId: person.id,
      viewerToken: VIEWER,
      surface: "test:surface",
      limit: 2,
    });

    expect(proposals).toHaveLength(2);
    const rows = await storedImpressions();
    expect(rows).toHaveLength(2); // the third (cut by limit) job has NO row
    const expectedHash = createHash("sha256")
      .update(rows.map((row) => row.itemRef).join("\n"))
      .digest("hex");
    rows.forEach((row, index) => {
      expect(row.surface).toBe("test:surface");
      expect(row.viewerToken).toBe(VIEWER);
      expect(row.itemKind).toBe("job");
      expect(row.rank).toBe(index);
      expect(row.setHash).toBe(expectedHash);
      expect(row.rankerVersion).toBe(MATCH_RANKER_VERSION);
      expect(row.score).toBeCloseTo(proposals[index]?.score ?? Number.NaN, 5);
      expect(row.provenance).toBe("observed");
      expect(row.organizationId).toBe(organizationId);
    });
  });
});

describe("exposure-or-fail", () => {
  it("a failing impressions write fails the whole call and persists nothing", async () => {
    const person = await seedPerson(resume());
    await seedJob(matchedPosting());

    await warm();
    await expect(
      matchJobsForPerson(
        t.db,
        null,
        { personId: person.id, viewerToken: VIEWER },
        {
          recordImpressions: async () => {
            throw new Error("impressions unavailable");
          },
        },
      ),
    ).rejects.toThrow("impressions unavailable");
    expect(await storedImpressions()).toHaveLength(0);
  });
});

describe("rerank seam", () => {
  it("an order-reversing reranker reverses the proposals AND the logged ranks follow the final order", async () => {
    const person = await seedPerson(resume());
    const matched = await seedJob(matchedPosting());
    const disjoint = await seedJob(disjointPosting());

    await warm();
    const proposals = await matchJobsForPerson(
      t.db,
      null,
      { personId: person.id, viewerToken: VIEWER },
      { reranker: reversingReranker },
    );

    expect(proposals).toHaveLength(2);
    const hiringOrganization = { name: "organization" };
    expect(proposals[0]?.job).toEqual({ ...disjointPosting(), hiringOrganization }); // reversed: worst first
    expect(proposals[1]?.job).toEqual({ ...matchedPosting(), hiringOrganization });
    const rows = await storedImpressions();
    expect(rows.map((row) => [row.rank, row.itemRef])).toEqual([
      [0, disjoint.id],
      [1, matched.id],
    ]);
  });

  it("hands the reranker the source text cut at 2000 characters and each row's 3 strongest snippets", async () => {
    await seedPerson(resume());
    const job = await seedJob(
      jobPostingSchema.parse({
        ...matchedPosting(),
        description: `${SUMMARY_VERBATIM} ${"resilient services pipeline ".repeat(120)}`,
      }),
    );

    await warm();
    const seen: { query: string; texts: string[] }[] = [];
    const capturingReranker: Reranker = {
      rerank(query, candidates) {
        seen.push({ query, texts: candidates.map((candidate) => candidate.text) });
        return Promise.resolve(
          candidates.map((candidate, index) => ({ id: candidate.id, score: 1 / (index + 1) })),
        );
      },
    };
    const proposals = await matchPersonsForJob(
      t.db,
      { organizationId },
      { jobId: job.id, viewerToken: VIEWER, surface: "web:candidate-match" },
      { reranker: capturingReranker },
    );

    expect(seen).toHaveLength(1);
    expect(seen[0]?.query).toHaveLength(2000);
    // The row stores four sections; the weakest (basics) is left out.
    expect(proposals[0]?.explanation?.sections.map((section) => section.section)).toEqual([
      "summary",
      "work",
      "skills",
      "basics",
    ]);
    expect(seen[0]?.texts).toEqual([
      `${SUMMARY_VERBATIM}\nDeveloper @ Acme\nOwned the billing pipeline.\n${SKILL_VERBATIM}`,
    ]);
  });
});

describe("explanation capture", () => {
  it("every impression row carries context.explanation = the proposal's explanation minus snippets", async () => {
    const person = await seedPerson(resume());
    await seedJob(matchedPosting());
    await seedJob(disjointPosting());

    await warm();
    const proposals = await matchJobsForPerson(t.db, null, {
      personId: person.id,
      viewerToken: VIEWER,
    });

    const rows = await storedImpressions();
    expect(rows).toHaveLength(proposals.length);
    rows.forEach((row, index) => {
      const captured = (row.context as { explanation: unknown }).explanation;
      // Parses against the strict PII-free capture schema…
      expect(matchExplanationCaptureSchema.parse(captured)).toEqual(captured);
      // …and deep-equals the returned proposal's explanation minus snippets.
      const explanation = proposals[index]?.explanation;
      expect(explanation).toBeDefined();
      if (explanation === undefined) return;
      expect(captured).toEqual(matchExplanationToCapture(explanation));
    });
  });

  it("the person direction stamps the served jobId beside the explanation", async () => {
    await seedPerson(resume());
    const job = await seedJob(matchedPosting());

    await warm();
    await matchPersonsForJob(
      t.db,
      { organizationId },
      { jobId: job.id, viewerToken: VIEWER, surface: "web:candidate-match" },
    );

    const rows = await storedImpressions();
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) {
      const context = row.context as { jobId?: unknown; explanation?: unknown };
      // The pair is recoverable from the log alone: item_ref = person's
      // subject_token, context.jobId = the served job.
      expect(context.jobId).toBe(job.id);
      expect(context.explanation).toBeDefined();
    }

    // The mirror direction stays unstamped: a job list serves many jobs, so
    // there is no ONE served job to name (item_ref is the job id already).
    await truncateAll(t.db);
    organizationId = first(
      await t.db.insert(organizations).values({ name: "Aligned organization" }).returning(),
    ).id;
    const seeker = await seedPerson(resume());
    await seedJob(matchedPosting());
    await warm();
    await matchJobsForPerson(t.db, null, { personId: seeker.id, viewerToken: VIEWER });
    for (const row of await storedImpressions()) {
      expect((row.context as { jobId?: unknown }).jobId).toBeUndefined();
    }
  });

  it("captured context is PII-free behaviorally: no chunk text substring survives serialization", async () => {
    const person = await seedPerson(resume());
    await seedJob(matchedPosting());

    await warm();
    await matchJobsForPerson(t.db, null, { personId: person.id, viewerToken: VIEWER });

    const fixtureTexts = [
      SKILL_VERBATIM,
      SUMMARY_VERBATIM,
      "Owned the billing pipeline.",
      "Frontend Craftsperson",
      "Aiko Tanaka",
    ];
    for (const row of await storedImpressions()) {
      const serialized = JSON.stringify(row.context);
      expect(serialized).not.toContain("snippet");
      for (const text of fixtureTexts) {
        expect(serialized).not.toContain(text);
      }
    }
  });

  it("counterfactual: engine arithmetic reproduced exactly, tested against the returned set's cutoff", async () => {
    const person = await seedPerson(resume());
    await seedJob(matchedPosting());
    await seedJob(disjointPosting());

    await warm();
    const proposals = await matchJobsForPerson(t.db, null, {
      personId: person.id,
      viewerToken: VIEWER,
    });

    const minScore = Math.min(...proposals.map((proposal) => proposal.score));
    let verified = 0;
    for (const proposal of proposals) {
      const explanation = proposal.explanation;
      if (explanation === undefined) continue;
      if (explanation.sections.length < 2) {
        expect(explanation.counterfactual).toBeNull();
        continue;
      }
      const top = explanation.sections[0];
      expect(explanation.counterfactual).not.toBeNull();
      if (explanation.counterfactual === null || top === undefined) continue;
      expect(explanation.counterfactual.section).toBe(top.section);
      // v2: the counterfactual lives in the displayed (combined) domain —
      // the forward remainder re-combined with the unchanged reverse
      // evidence for a windowed owner.
      const forwardWithout = normalizeMatchScore(
        explanation.fusedScore - top.weight,
        explanation.rankingCount,
      );
      const reverse = explanation.reciprocal?.reverse ?? null;
      expect(explanation.counterfactual.scoreWithout).toBe(
        explanation.reciprocal?.windowed && reverse !== null && forwardWithout > 0
          ? harmonicMean(forwardWithout, reverse)
          : forwardWithout,
      );
      expect(explanation.counterfactual.wouldDisplay).toBe(
        explanation.counterfactual.scoreWithout >= minScore,
      );
      verified += 1;
    }
    // The matched posting shares two sections' text — at least one proposal
    // must have exercised the ≥2-section counterfactual path.
    expect(verified).toBeGreaterThan(0);
  });
});

describe("decision-time version pinning", () => {
  it("matchJobsForPerson pins the source person's latest profile version and each job's latest job version", async () => {
    const person = await seedPerson(resume());
    const job = await seedJob(matchedPosting());
    await t.db.insert(profileVersions).values([
      { personId: person.id, version: 1, resume: resume() },
      { personId: person.id, version: 3, resume: resume() },
    ]);
    await t.db
      .insert(jobVersions)
      .values([
        { organizationId: organizationId, jobId: job.id, version: 2, posting: matchedPosting() },
      ]);

    await warm();
    const proposals = await matchJobsForPerson(t.db, null, {
      personId: person.id,
      viewerToken: VIEWER,
    });

    expect(proposals[0]?.explanation?.profileVersion).toBe(3);
    expect(proposals[0]?.explanation?.jobVersion).toBe(2);
    const [row] = await storedImpressions();
    const captured = matchExplanationCaptureSchema.parse(
      (row!.context as { explanation: unknown }).explanation,
    );
    expect(captured.profileVersion).toBe(3);
    expect(captured.jobVersion).toBe(2);
  });

  it("matchPersonsForJob pins each counterpart person's latest profile version and the source job's version", async () => {
    const person = await seedPerson(resume());
    const job = await seedJob(matchedPosting());
    await t.db
      .insert(profileVersions)
      .values([{ personId: person.id, version: 7, resume: resume() }]);
    await t.db
      .insert(jobVersions)
      .values([
        { organizationId: organizationId, jobId: job.id, version: 4, posting: matchedPosting() },
      ]);

    await warm();
    const proposals = await matchPersonsForJob(
      t.db,
      { organizationId },
      { jobId: job.id, viewerToken: VIEWER },
    );

    expect(proposals[0]?.explanation?.profileVersion).toBe(7);
    expect(proposals[0]?.explanation?.jobVersion).toBe(4);
    const [row] = await storedImpressions();
    const captured = matchExplanationCaptureSchema.parse(
      (row!.context as { explanation: unknown }).explanation,
    );
    expect(captured.profileVersion).toBe(7);
    expect(captured.jobVersion).toBe(4);
  });

  it("no versions exist → both pins are null, in both directions", async () => {
    const person = await seedPerson(resume());
    const job = await seedJob(matchedPosting());

    await warm();
    const jobsForPerson = await matchJobsForPerson(t.db, null, {
      personId: person.id,
      viewerToken: VIEWER,
    });
    expect(jobsForPerson[0]?.explanation?.profileVersion).toBeNull();
    expect(jobsForPerson[0]?.explanation?.jobVersion).toBeNull();

    const personsForJob = await matchPersonsForJob(
      t.db,
      { organizationId },
      { jobId: job.id, viewerToken: VIEWER },
    );
    expect(personsForJob[0]?.explanation?.profileVersion).toBeNull();
    expect(personsForJob[0]?.explanation?.jobVersion).toBeNull();

    for (const row of await storedImpressions()) {
      const captured = matchExplanationCaptureSchema.parse(
        (row.context as { explanation: unknown }).explanation,
      );
      expect(captured.profileVersion).toBeNull();
      expect(captured.jobVersion).toBeNull();
    }
  });
});

/**
 * Reciprocal fixture (person->jobs): the seeker P prefers J1 on forward
 * content (four work chunks feed its description). Eight crowd resumes repeat
 * J1's chunk texts, so J1's own table ranks them ahead of P. While that table
 * is not computed, P's reverse standing at J1 is the deterministic floor. J2
 * reciprocates: P's summary and skills are its description and skills
 * verbatim. Every margin is absence-based (a whole RRF term), so sim-0 tie
 * jitter cannot flip any asserted order.
 */
const RECIP_SUMMARY = "delta epsilon rustlang";
const RECIP_WORK_SUMMARY = "alpha beta gamma zeta";

function reciprocalSeeker(): CandidateProfile {
  return candidateProfileSchema.parse({
    schemaVersion: CANDIDATE_PROFILE_VERSION,
    basics: { name: "Pat Query", summary: RECIP_SUMMARY },
    desiredLocations: ["JP"],
    mobility: "open_to_move",
    openToWork: true,
    work: [1, 2, 3, 4].map((index) => ({
      name: `Acme${index}`,
      position: `Engineer${index}`,
      summary: RECIP_WORK_SUMMARY,
    })),
    skills: [{ name: "rustlang" }],
  });
}

/** J1 — the forward star: P's work text feeds its description. */
function forwardStarPosting(): JobPosting {
  return jobPostingSchema.parse({
    schemaVersion: JOB_POSTING_VERSION,
    title: "Zebraone",
    description: RECIP_WORK_SUMMARY,
    hiringOrganization: { name: "orgzebra" },
    skills: ["sigma", "tau"],
  });
}

/** J2 — the mutual fit: P's summary and skills verbatim. */
function mutualPosting(): JobPosting {
  return jobPostingSchema.parse({
    schemaVersion: JOB_POSTING_VERSION,
    title: "Yaktwo",
    description: RECIP_SUMMARY,
    hiringOrganization: { name: "orgyak" },
    skills: ["rustlang"],
  });
}

/** One of the eight resumes that repeat J1's chunk texts. */
function crowdResume(index: number): CandidateProfile {
  return candidateProfileSchema.parse({
    schemaVersion: CANDIDATE_PROFILE_VERSION,
    basics: { name: `Cora${index}`, summary: RECIP_WORK_SUMMARY },
    desiredLocations: ["JP"],
    mobility: "open_to_move",
    openToWork: true,
    // Work chunk text "Zebraone @ orgzebra" — exactly J1's title chunk.
    work: [{ name: "orgzebra", position: "Zebraone" }],
    skills: [{ name: "sigma" }, { name: "tau" }],
  });
}

async function seedReciprocalCorpus() {
  const person = await seedPerson(reciprocalSeeker());
  const star = await seedJob(forwardStarPosting());
  const mutual = await seedJob(mutualPosting());
  for (let index = 1; index <= 8; index += 1) {
    await seedPerson(crowdResume(index));
  }
  return { person, star, mutual };
}

describe("reciprocal combine (person->jobs) — stored rankings", () => {
  it("default pipeline is two-sided: the mutual fit overtakes the forward star; injecting passthroughCombine reproduces forward-only order", async () => {
    const { person, star, mutual } = await seedReciprocalCorpus();
    // The seeker's own table (the forward ranking) and the mutual fit's table
    // (its reverse evidence about P) are computed; the star's table is NOT,
    // so no stored row about P exists there — the floor applies.
    await warmOnly([
      { ownerType: "person", ownerId: person.id },
      { ownerType: "job", ownerId: mutual.id },
    ]);
    const input = { personId: person.id, viewerToken: VIEWER, limit: 2 };

    // Regression twin FIRST (its impressions are separated by a truncate).
    const forwardOnly = await matchJobsForPerson(t.db, null, input, {
      combine: passthroughCombine,
    });
    expect(forwardOnly.map((proposal) => proposal.itemRef)).toEqual([star.id, mutual.id]);
    await t.db.execute(sql`TRUNCATE impressions`);

    const reciprocal = await matchJobsForPerson(t.db, null, input);
    expect(reciprocal.map((proposal) => proposal.itemRef)).toEqual([mutual.id, star.id]);

    // Floor semantics: the star's table holds no row about P, so the
    // logged/returned reverse value is exactly the deterministic floor and
    // `windowed` (= reverse evidence existed) is false — and the mutual fit's
    // real evidence beats it.
    const starProposal = reciprocal.find((proposal) => proposal.itemRef === star.id);
    const mutualProposal = reciprocal.find((proposal) => proposal.itemRef === mutual.id);
    expect(starProposal?.explanation?.reciprocal).toMatchObject({
      reverse: RECIPROCAL_REVERSE_FLOOR,
      windowed: false,
    });
    const mutualReciprocal = mutualProposal?.explanation?.reciprocal;
    expect(mutualReciprocal?.windowed).toBe(true);
    expect(mutualReciprocal?.reverse ?? 0).toBeGreaterThan(RECIPROCAL_REVERSE_FLOOR);
    // The reverse evidence IS the stored row: the mutual job's own table
    // holds P, and its normalized forward score there is what was served.
    const [mutualTableRow] = await readReverseStandings(t.db, {
      direction: "person_to_job",
      sourceId: person.id,
      counterpartIds: [mutual.id],
    });
    expect(mutualTableRow).toBeDefined();
    expect(mutualReciprocal?.reverse).toBe(mutualTableRow?.forwardScore);
    // The forward side is the stored row too.
    const [starRow] = (
      await readForwardRankings(t.db, { direction: "person_to_job", sourceId: person.id })
    ).filter((row) => row.jobId === star.id);
    expect(starProposal?.explanation?.reciprocal?.forward).toBe(starRow?.forwardScore);

    // Combined = harmonic(forward, reverse) for EVERY returned proposal —
    // the floored one included — and the proposal score IS it.
    for (const proposal of reciprocal) {
      const reciprocalEvidence = proposal.explanation?.reciprocal;
      expect(reciprocalEvidence).toBeDefined();
      if (reciprocalEvidence === undefined || reciprocalEvidence.reverse === null) continue;
      expect(proposal.score).toBeCloseTo(
        harmonicMean(reciprocalEvidence.forward, reciprocalEvidence.reverse),
        12,
      );
      expect(proposal.score).toBe(reciprocalEvidence.combined);
    }
  });

  it("reverse evidence is the counterpart's stored table: computing the star's table flips its pair from the floor to evidence", async () => {
    const { person, star, mutual } = await seedReciprocalCorpus();
    await warmOnly([
      { ownerType: "person", ownerId: person.id },
      { ownerType: "job", ownerId: mutual.id },
    ]);
    const input = { personId: person.id, viewerToken: VIEWER, limit: 2 };
    const before = await matchJobsForPerson(t.db, null, input);
    expect(
      before.find((proposal) => proposal.itemRef === star.id)?.explanation?.reciprocal,
    ).toMatchObject({ reverse: RECIPROCAL_REVERSE_FLOOR, windowed: false });

    await warmOnly([{ ownerType: "job", ownerId: star.id }]);
    const after = await matchJobsForPerson(t.db, null, input);
    const starReciprocal = after.find((proposal) => proposal.itemRef === star.id)?.explanation
      ?.reciprocal;
    expect(starReciprocal?.windowed).toBe(true);
    expect(starReciprocal?.reverse ?? 0).toBeGreaterThan(RECIPROCAL_REVERSE_FLOOR);
  });

  it("the stored rankings are material, not exposure: exactly one row per returned proposal, scored with the combined score under the reciprocal base id", async () => {
    const { person } = await seedReciprocalCorpus();
    await warm();

    const proposals = await matchJobsForPerson(t.db, null, {
      personId: person.id,
      viewerToken: VIEWER,
      limit: 2,
    });

    // Every owner's table was computed (the precompute wrote rows for all of
    // them) yet the log carries only the returned exposures — stored rows are
    // not exposure, and neither is the reverse read.
    const rows = await storedImpressions();
    expect(rows).toHaveLength(proposals.length);
    rows.forEach((row, index) => {
      expect(row.rankerVersion).toBe(MATCH_RANKER_VERSION);
      expect(row.score).toBeCloseTo(proposals[index]?.score ?? Number.NaN, 5);
    });
  });
});

/**
 * The mirror fixture (job->persons): the query job JQ prefers P1 on forward
 * content (its title and description tokens live in P1's work chunks), P2
 * reciprocates verbatim (summary = JQ's description, skills = JQ's skills).
 * Whether JQ has reverse evidence at P1 is a matter of which tables are
 * computed: P1's table is left un-warmed, so the floor applies there.
 */
function questPosting(): JobPosting {
  return jobPostingSchema.parse({
    schemaVersion: JOB_POSTING_VERSION,
    title: "Quest",
    description: RECIP_WORK_SUMMARY,
    hiringOrganization: { name: "orgq" },
    skills: ["sigma", "tau"],
  });
}

function reverseFloorCandidate(): CandidateProfile {
  return candidateProfileSchema.parse({
    schemaVersion: CANDIDATE_PROFILE_VERSION,
    basics: { name: "Pia One" },
    desiredLocations: ["JP"],
    mobility: "open_to_move",
    openToWork: true,
    work: [
      { name: "Firm1", position: "Quest", summary: RECIP_WORK_SUMMARY },
      { name: "Firm2", position: "Home", summary: RECIP_WORK_SUMMARY },
    ],
    skills: [{ name: "sigma" }, { name: "tau" }, { name: "upsilon" }],
  });
}

function mutualCandidate(): CandidateProfile {
  return candidateProfileSchema.parse({
    schemaVersion: CANDIDATE_PROFILE_VERSION,
    basics: { name: "Pau Two", summary: RECIP_WORK_SUMMARY },
    desiredLocations: ["JP"],
    mobility: "open_to_move",
    openToWork: true,
    // Unrelated work satisfies eligibility without helping the ranking.
    work: [{ name: "Nowhere", position: "Bystander" }],
    skills: [{ name: "sigma" }, { name: "tau" }],
  });
}

describe("reciprocal combine (job->persons mirror) — stored rankings", () => {
  it("the mutual candidate overtakes the forward star; passthrough reproduces forward-only order; floor (un-warmed counterpart) + zero extra impressions hold", async () => {
    const star = await seedPerson(reverseFloorCandidate());
    const mutual = await seedPerson(mutualCandidate());
    const job = await seedJob(questPosting());
    // JQ's own table and the mutual candidate's table; the star's table stays
    // un-computed (no stored row about JQ there → the floor).
    await warmOnly([
      { ownerType: "job", ownerId: job.id },
      { ownerType: "person", ownerId: mutual.id },
    ]);
    const input = { jobId: job.id, viewerToken: VIEWER, limit: 2 };

    const forwardOnly = await matchPersonsForJob(t.db, { organizationId }, input, {
      combine: passthroughCombine,
    });
    expect(forwardOnly.map((proposal) => proposal.itemRef)).toEqual([
      star.subjectToken,
      mutual.subjectToken,
    ]);
    await t.db.execute(sql`TRUNCATE impressions`);

    const reciprocal = await matchPersonsForJob(t.db, { organizationId }, input);
    expect(reciprocal.map((proposal) => proposal.itemRef)).toEqual([
      mutual.subjectToken,
      star.subjectToken,
    ]);

    const starProposal = reciprocal.find((proposal) => proposal.itemRef === star.subjectToken);
    expect(starProposal?.explanation?.reciprocal).toMatchObject({
      reverse: RECIPROCAL_REVERSE_FLOOR,
      windowed: false,
    });
    const mutualProposal = reciprocal.find((proposal) => proposal.itemRef === mutual.subjectToken);
    expect(mutualProposal?.explanation?.reciprocal?.windowed).toBe(true);
    expect(mutualProposal?.explanation?.reciprocal?.reverse ?? 0).toBeGreaterThan(
      RECIPROCAL_REVERSE_FLOOR,
    );
    // The mirror reads its reverse evidence from the PERSON's table.
    const [mutualTableRow] = await readReverseStandings(t.db, {
      direction: "job_to_person",
      sourceId: job.id,
      counterpartIds: [mutual.id],
    });
    expect(mutualProposal?.explanation?.reciprocal?.reverse).toBe(mutualTableRow?.forwardScore);

    const rows = await storedImpressions();
    expect(rows).toHaveLength(reciprocal.length);
    rows.forEach((row, index) => {
      expect(row.rankerVersion).toBe(MATCH_RANKER_VERSION);
      expect(row.score).toBeCloseTo(reciprocal[index]?.score ?? Number.NaN, 5);
    });
  });
});

describe("no reciprocal window — every stored row is two-sided", () => {
  /** Records the exact candidate order the combine stage handed the reranker. */
  function capturingReranker() {
    const seen: string[][] = [];
    const reranker: Reranker = {
      rerank(_query, candidates, topN) {
        seen.push(candidates.map((candidate) => candidate.id));
        const limit = topN ?? candidates.length;
        return Promise.resolve(
          candidates
            .slice(0, limit)
            .map((candidate, index) => ({ id: candidate.id, score: 1 / (index + 1) })),
        );
      },
    };
    return { reranker, seen };
  }

  it("limit 1: the reranker sees EVERY stored row in combined order — a low-forward job with reverse evidence overtakes a higher-forward star without it", async () => {
    const { person, star, mutual } = await seedReciprocalCorpus();
    // A third job with NO lexical hook (tokens disjoint from every other
    // fixture document): it enters P's stored ranking on dense membership
    // alone (pool 100 ≫ total chunks), deterministically BEHIND the star's
    // whole BM25 terms. Disjointness keeps the mutual-vs-tail margin
    // absence-based — a shared token put it within sim-0 UUID-tie jitter.
    const tail = await seedJob(
      jobPostingSchema.parse({
        schemaVersion: JOB_POSTING_VERSION,
        title: "Nunavut",
        description: "omega psi chi",
        hiringOrganization: { name: "orgnuna" },
      }),
    );
    // P's table, the mutual fit's table and the TAIL's table are computed
    // (the tail's table holds P — its reverse evidence); the star's is not.
    await warmOnly([
      { ownerType: "person", ownerId: person.id },
      { ownerType: "job", ownerId: mutual.id },
      { ownerType: "job", ownerId: tail.id },
    ]);
    const stored = await readForwardRankings(t.db, {
      direction: "person_to_job",
      sourceId: person.id,
    });
    const storedIds = stored.map((row) => row.jobId);
    // Anti-vacuity: the stored ranking has more than two rows, so a cut at the
    // limit or at twice the limit would show, and the star sits ahead of the
    // tail on forward.
    expect(storedIds.length).toBeGreaterThan(2);
    expect(storedIds.indexOf(star.id)).toBeLessThan(storedIds.indexOf(tail.id));

    const { reranker, seen } = capturingReranker();
    const proposals = await matchJobsForPerson(
      t.db,
      null,
      { personId: person.id, viewerToken: VIEWER, limit: 1 },
      { reranker },
    );

    // Every stored row reached the reranker, in combined order: the tail's
    // reverse evidence lifts it over the floored star.
    expect(seen).toHaveLength(1);
    expect(seen[0]).toHaveLength(storedIds.length);
    expect(new Set(seen[0])).toEqual(new Set(storedIds));
    expect(seen[0]?.slice(0, 3)).toEqual([mutual.id, tail.id, star.id]);
    // Only the top proposal is returned and logged (limit 1).
    expect(proposals.map((proposal) => proposal.itemRef)).toEqual([mutual.id]);
    expect(proposals[0]?.explanation?.reciprocal?.windowed).toBe(true);
    expect(await storedImpressions()).toHaveLength(1);

    // Margin sentinel, recomputed from the stored rows exactly as the combine
    // scores them. The margin is absence-based, so it holds over EVERY UUID
    // tie order: the token-disjoint tail caps at c_tail ≤ harm(7/13, 1) =
    // 0.70, while the mutual fit's two whole BM25 rank-0 terms and its
    // reverse evidence floor it at c_mutual ≥ harm(0.675, 61/69) > 0.76.
    // 0.05 sits under that ≥ 0.06 worst-case gap — fixture drift eroding the
    // whole-term margin turns into a deterministic red here, not a rank flake.
    const reverseRows = await readReverseStandings(t.db, {
      direction: "person_to_job",
      sourceId: person.id,
      counterpartIds: [mutual.id, tail.id],
    });
    const reverseByJob = new Map(reverseRows.map((row) => [row.jobId, row.forwardScore]));
    const combinedOf = (jobId: string) => {
      const forward = stored.find((row) => row.jobId === jobId)?.forwardScore;
      const reverse = reverseByJob.get(jobId);
      expect(forward).toBeDefined();
      expect(reverse).toBeDefined();
      return harmonicMean(forward ?? 0, reverse ?? 0);
    };
    const margin = combinedOf(mutual.id) - combinedOf(tail.id);
    expect(margin).toBeGreaterThanOrEqual(0.05);
  });

  it.each([
    {
      change: "unpublished",
      vanish: (jobId: string) =>
        t.db.update(jobs).set({ publishedAt: null }).where(eq(jobs.id, jobId)),
    },
    {
      change: "put on hold",
      vanish: (jobId: string) => setRecruitmentForTest(t.db, { organizationId, jobId }, "on_hold"),
    },
  ])(
    "a finalist $change between phases under-fills the limit — survivors keep their order, nothing is promoted",
    async ({ vanish }) => {
      const { person, star, mutual } = await seedReciprocalCorpus();
      await warm();

      // The mutual fit (combined top-1) changes after the early check read it.
      // The final load checks again and drops it before the write.
      const changeWhileRanking: Reranker = {
        async rerank(query, candidates, topN) {
          await vanish(mutual.id);
          return await identityReranker.rerank(query, candidates, topN);
        },
      };
      const proposals = await matchJobsForPerson(
        t.db,
        null,
        { personId: person.id, viewerToken: VIEWER, limit: 2 },
        { reranker: changeWhileRanking },
      );

      expect(proposals.map((proposal) => proposal.itemRef)).toEqual([star.id]);
      expect((await storedImpressions()).map((row) => row.itemRef)).toEqual([star.id]);
    },
  );
});

describe("serve reads stored rankings only (ADR-0072) — statement spy", () => {
  it("a full match call in BOTH directions issues no retrieval statement: no `<=>`, no `@@@`, no capability probe", async () => {
    const person = await seedPerson(resume());
    const job = await seedJob(matchedPosting());
    await warm();
    const statements: string[] = [];
    const spyDb = drizzle(t.pool, {
      logger: {
        logQuery(query) {
          statements.push(query);
        },
      },
    });
    // An un-probed process: a serve that consulted the capability would
    // show the catalog query on the spy.
    resetBm25CapabilityCache();

    const jobsForPerson = await matchJobsForPerson(spyDb, null, {
      personId: person.id,
      viewerToken: VIEWER,
    });
    const personsForJob = await matchPersonsForJob(
      spyDb,
      { organizationId },
      { jobId: job.id, viewerToken: VIEWER },
    );

    // Non-vacuous: both directions proposed and logged THROUGH the spy, and
    // the spy saw the stored-ranking read and the impressions write.
    expect(jobsForPerson.map((proposal) => proposal.itemRef)).toEqual([job.id]);
    expect(personsForJob.map((proposal) => proposal.itemRef)).toEqual([person.subjectToken]);
    expect(statements.length).toBeGreaterThan(0);
    expect(statements.some((statement) => statement.includes("match_rankings"))).toBe(true);
    expect(statements.some((statement) => statement.includes("impressions"))).toBe(true);
    for (const statement of statements) {
      expect(statement).not.toContain("<=>");
      expect(statement).not.toContain("@@@");
      expect(statement).not.toContain("pg_extension");
    }
    // logged ≡ returned through the spy too.
    expect(await storedImpressions()).toHaveLength(2);
  });
});

describe("score / rationale determinism", () => {
  it("scores are in (0, 1], order-preserving vs fusion; identical inputs give identical rationales naming top sections", async () => {
    const person = await seedPerson(resume());
    await seedJob(matchedPosting());
    await seedJob(disjointPosting());
    await warm();

    const input = { personId: person.id, viewerToken: VIEWER };
    const run1 = await matchJobsForPerson(t.db, null, input);
    const run2 = await matchJobsForPerson(t.db, null, input);

    expect(run2).toEqual(run1);
    for (const proposal of run1) {
      expect(proposal.score).toBeGreaterThan(0);
      expect(proposal.score).toBeLessThanOrEqual(1);
      expect(proposal.rationale).toMatch(/^Content match on /);
    }
    const scores = run1.map((proposal) => proposal.score);
    expect([...scores].sort((a, b) => b - a)).toEqual(scores);
    // The top proposal's rationale names its strongest contributing section(s).
    expect(run1[0]?.rationale).toMatch(/skills|description|title/);
  });
});

describe("the consent fold on the employer direction (ADR-0200)", () => {
  it("a below-full counterpart rides as the anonymous projection with the fixed rationale and no explanation; a full grant opens the document", async () => {
    // Bypass seedPerson's baseline grant: insert + reindex directly.
    const person = first(
      await t.db
        .insert(persons)
        .values({ name: "Anonymous Candidate", resume: resume() })
        .returning(),
    );
    await reindexPerson(t.db, { personId: person.id }, fakeEmbedder());
    const job = await seedJob(matchedPosting());
    await warm();

    const [closed] = await matchPersonsForJob(
      t.db,
      { organizationId },
      { jobId: job.id, viewerToken: VIEWER },
    );
    expect(closed).toBeDefined();
    if (closed === undefined) throw new Error("expected a proposal");
    expect("basics" in closed.candidate).toBe(false);
    expect("mobility" in closed.candidate).toBe(false);
    expect(closed.rationale).toBe(ANONYMOUS_MATCH_RATIONALE);
    expect(closed.explanation).toBeUndefined();
    // The judgment aids stay: score, itemRef, and the job document.
    expect(closed.score).toBeGreaterThan(0);
    expect(closed.itemRef).toBe(person.subjectToken);

    await grantConsent(t.db, {
      personId: person.id,
      actorPersonId: person.id,
      granteeOrganizationId: organizationId,
      level: "full",
    });
    const [opened] = await matchPersonsForJob(
      t.db,
      { organizationId },
      { jobId: job.id, viewerToken: VIEWER },
    );
    expect(opened?.candidate).toEqual(stripIntentFields(resume()));
    expect(opened?.explanation).toBeDefined();
  });

  it("a full grant still never carries the four intent fields on the served document (ADR-0117)", async () => {
    const withIntent = candidateProfileSchema.parse({
      ...resume(),
      mobility: "actively_looking",
      openToWork: true,
    });
    const person = first(
      await t.db
        .insert(persons)
        .values({ name: "Interested Candidate", resume: withIntent })
        .returning(),
    );
    await reindexPerson(t.db, { personId: person.id }, fakeEmbedder());
    const job = await seedJob(matchedPosting());
    await warm();
    await grantConsent(t.db, {
      personId: person.id,
      actorPersonId: person.id,
      granteeOrganizationId: organizationId,
      level: "full",
    });

    const proposals = await matchPersonsForJob(
      t.db,
      { organizationId },
      { jobId: job.id, viewerToken: VIEWER },
    );
    const opened = proposals.find((proposal) => proposal.itemRef === person.subjectToken);
    expect(opened).toBeDefined();
    // Everything but the intent fields — were the full arm a pass-through,
    // this would equal withIntent and the two absence pins would go red.
    expect(opened?.candidate).toEqual(stripIntentFields(withIntent));
    expect("mobility" in (opened?.candidate ?? {})).toBe(false);
    expect("openToWork" in (opened?.candidate ?? {})).toBe(false);
  });
});

describe("the person direction is the person's own read (ADR-0200)", () => {
  /** Basics AND all four ADR-0084 intent fields present — the leak fixture. */
  function intentResume(): CandidateProfile {
    return candidateProfileSchema.parse({
      ...resume(),
      mobility: "actively_looking",
      sideJobDesire: "open",
      openToWork: true,
      availability: { weeklyHours: 20 },
    });
  }

  /** Insert + reindex WITHOUT seedPerson's baseline grant. */
  async function seedUngrantedPerson(doc: CandidateProfile) {
    const person = first(
      await t.db
        .insert(persons)
        .values({ name: doc.basics.name ?? "", resume: doc })
        .returning(),
    );
    await reindexPerson(t.db, { personId: person.id }, fakeEmbedder());
    return person;
  }

  it("AC3: context null (the person's own read) serves the raw canonical document, intent fields present", async () => {
    const doc = intentResume();
    const person = await seedUngrantedPerson(doc);
    await seedJob(matchedPosting());
    await warm();

    const [proposal] = await matchJobsForPerson(t.db, null, {
      personId: person.id,
      viewerToken: VIEWER,
    });
    expect(proposal).toBeDefined();
    // Byte-identical self read: the raw document, intent fields positively present.
    expect(proposal?.candidate).toEqual(doc);
    expect((proposal!.candidate as CandidateProfile).mobility).toBe("actively_looking");
    expect((proposal!.candidate as CandidateProfile).openToWork).toBe(true);
    expect((proposal!.candidate as CandidateProfile).basics.name).toBe("Aiko Tanaka");
  });

  it("an organization context is refused before any serve: the call rejects and no impression row is written", async () => {
    const doc = intentResume();
    const person = await seedUngrantedPerson(doc);
    await seedJob(matchedPosting());
    await warm();
    const input = { personId: person.id, viewerToken: VIEWER };

    // A caller type-checked against an older signature still passes one at runtime.
    // @ts-expect-error the person's own read takes only `null`
    await expect(matchJobsForPerson(t.db, { organizationId }, input)).rejects.toThrow(TypeError);
    expect(await storedImpressions()).toHaveLength(0);
    // The same fixture serves the person's own read, so the refusal above is the
    // context's doing and not an empty ranking.
    expect(await matchJobsForPerson(t.db, null, input)).not.toHaveLength(0);
  });
});

describe("a job that stopped recruiting", () => {
  it("is served to nobody, serves nobody and records no showing in either direction until it reopens", async () => {
    const person = await seedPerson(resume());
    const job = await seedJob(matchedPosting());
    await warm();
    const serve = async () => ({
      jobs: (
        await matchJobsForPerson(t.db, null, { personId: person.id, viewerToken: VIEWER })
      ).map((proposal) => proposal.itemRef),
      persons: (
        await matchPersonsForJob(t.db, { organizationId }, { jobId: job.id, viewerToken: VIEWER })
      ).map((proposal) => proposal.itemRef),
    });
    for (const state of STOPPED_STATES) {
      await setRecruitmentForTest(t.db, { organizationId, jobId: job.id }, state);
      expect(await serve(), state).toEqual({ jobs: [], persons: [] });
    }
    expect(await storedImpressions()).toEqual([]);

    await setRecruitmentForTest(t.db, { organizationId, jobId: job.id }, "open");
    expect(await serve()).toEqual({ jobs: [job.id], persons: [person.subjectToken] });
    expect(await storedImpressions()).toHaveLength(2);
  });
});

describe("a person's recommendations leave out the jobs that take no new interest (ADR-0133)", () => {
  /**
   * Four jobs that outrank two open ones: one of a stopped company, one that is
   * stopped itself, one on hold and one unpublished. `standing` is the whole
   * ranking as it was before any of them stopped.
   */
  async function seedStoppedJobsAboveOpenOnes() {
    const person = await seedPerson(resume());
    const stoppedCompany = first(
      await t.db.insert(organizations).values({ name: "stopped company" }).returning(),
    ).id;
    const weaker = (description: string) =>
      seedJob(jobPostingSchema.parse({ ...disjointPosting(), description }));
    const ofStoppedCompany = await seedJob(matchedPosting(), stoppedCompany);
    const stopped = await seedJob(matchedPosting());
    const onHold = await seedJob(matchedPosting());
    const unpublished = await seedJob(matchedPosting());
    const open = [await weaker("Keeps the ledger tidy."), await weaker("Runs the night desk.")];
    await warm();

    const serve = async (
      input: Pick<MatchJobsForPersonInput, "limit" | "isOrganizationExcluded">,
    ) =>
      (
        await matchJobsForPerson(t.db, null, {
          personId: person.id,
          viewerToken: VIEWER,
          ...input,
        })
      ).map(({ itemRef, score }) => ({ itemRef, score }));
    const standing = await serve({ limit: 10 });
    expect(
      standing
        .slice(4)
        .map((row) => row.itemRef)
        .sort(),
    ).toEqual(open.map((job) => job.id).sort());
    await setRecruitmentForTest(t.db, { organizationId, jobId: onHold.id }, "on_hold");
    await t.db.update(jobs).set({ publishedAt: null }).where(eq(jobs.id, unpublished.id));
    await t.db.execute(sql`TRUNCATE impressions`);

    /** The ranking before the stops, without the jobs named. */
    const without = (...gone: { id: string }[]) =>
      standing.filter((row) => gone.every((job) => job.id !== row.itemRef));
    return { stoppedCompany, ofStoppedCompany, stopped, onHold, unpublished, serve, without };
  }

  it("fills every limit with jobs that accept interest, in their order and with their scores, logs only those and asks each company once inside the read", async () => {
    const world = await seedStoppedJobsAboveOpenOnes();
    const accepting = world.without(
      world.ofStoppedCompany,
      world.stopped,
      world.onHold,
      world.unpublished,
    );
    for (const limit of [10, 2, 1]) {
      const asked: string[] = [];
      const served = await world.serve({
        limit,
        isOrganizationExcluded: async (id, tx) => {
          // Reads on the read's own transaction, as a gate does (ADR-0265).
          // Another handle of this pool is refused here.
          const rows = await tx.select().from(organizations).where(eq(organizations.id, id));
          asked.push(...rows.map((row) => row.id));
          return id === world.stoppedCompany || new Set([world.stopped.id]);
        },
      });
      expect(served, `limit ${limit}`).toEqual(accepting.slice(0, limit));
      expect(asked.sort()).toEqual([organizationId, world.stoppedCompany].sort());
      expect((await storedImpressions()).map((row) => row.itemRef)).toEqual(
        served.map((row) => row.itemRef),
      );
      await t.db.execute(sql`TRUNCATE impressions`);
    }
  });

  it("returns and logs nothing while every company is stopped, and the stored ranking again once they accept", async () => {
    const world = await seedStoppedJobsAboveOpenOnes();
    expect(await world.serve({ isOrganizationExcluded: async () => true })).toEqual([]);
    expect(await storedImpressions()).toEqual([]);

    expect(await world.serve({ isOrganizationExcluded: async () => false })).toEqual(
      world.without(world.onHold, world.unpublished),
    );
  });

  it("with no answer handed in keeps a stopped company's jobs, and a job on hold or unpublished still takes no place", async () => {
    const world = await seedStoppedJobsAboveOpenOnes();
    const served = await world.serve({ limit: 3 });
    expect(served).toEqual(world.without(world.onHold, world.unpublished).slice(0, 3));
    expect(served.map((row) => row.itemRef)).toEqual(
      expect.arrayContaining([world.ofStoppedCompany.id, world.stopped.id]),
    );
  });
});

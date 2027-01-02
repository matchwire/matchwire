import {
  agreements,
  answerAgreement,
  consentRecords,
  createCandidateProfile,
  createJobPosting,
  findOpenThreadForPair,
  occupations,
  openThread,
  getCandidateProfile,
  getCandidateProposalForPerson,
  interests,
  loadProposalOptions,
  loadProposalTermsOption,
  matchCards,
  notificationDeliveries,
  organizations,
  orgMemberships,
  persons,
  publishJobPosting,
  saveJobPeople,
  setJobAssigneeOnly,
  setPersonLocale,
  SHARING_END_GRACE_MS,
  staffRecordViewer,
  sweepEndedSharing,
  recordAgreement,
  recordInterest,
  threadTopics,
  transitionCandidacy,
} from "@matchwire/db";
import {
  createTestDb,
  recordSelectionCommits,
  first,
  openCandidacyForTest,
  reachMutualForTest,
  seedEngineExposure,
  setRecruitmentForTest,
  STOPPED_STATES,
  type TestDb,
  truncateAll,
} from "@matchwire/db/testing";
import {
  CANDIDATE_PROFILE_VERSION,
  OPEN_THREAD_INPUT_VERSION,
  type CandidateProfile,
  type ViewerContext,
} from "@matchwire/schema";
import {
  type EditionRegistry,
  editionMetadataSlot,
  organizationRelationshipGateSlot,
} from "@matchwire/edition";
import { loadInlineEdition, oneRelationshipGate } from "@matchwire/edition/testing";
import type { Client } from "@modelcontextprotocol/client";
import { eq } from "drizzle-orm";
import {
  onTestFinished,
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from "vitest";
import { getConversationTool } from "./conversation-tools";
import { addRefusalTool } from "./disclosure-tools";
import { listEmployerThreadsTool } from "./employer-thread-tools";
import {
  expressInterestTool,
  listPersonInterestsTool,
  passMatchCardTool,
  saveIntentTool,
} from "./interest-tools";
import { withdrawFromSelectionTool } from "./selection-tools";
import { getPatrolDigestTool } from "./patrol-tools";
import {
  answerProposalTool,
  getProposalTool,
  listProposalOptionsTool,
  proposeJobsTool,
} from "./proposal-tools";
import {
  connectTools,
  publishablePosting,
  type ToolCallResult,
} from "./testing/confidential-job-world";
import { loadPausedOrganizations, restoreCommunityEdition } from "./testing/paused-organizations";
import type { ToolContext } from "./tool";
import { toolErrorEnvelopeSchema, toolErrorEnvelopeOf } from "./tool-error";
import { OTHER_PARTY_TEXT_RULE } from "./other-party-text";

/** A resume the engine's eligibility predicate admits (material, a desired location and an intention). */
const candidateResume = (): CandidateProfile => ({
  schemaVersion: CANDIDATE_PROFILE_VERSION,
  basics: { name: "Hana Smith", summary: "Eight years in SRE." },
  work: [{ name: "Acme", position: "SRE", provenance: "provided" }],
  desiredLocations: ["JP-13"],
  skills: [{ name: "TypeScript", provenance: "provided" }],
  mobility: "open_to_move",
  openToWork: true,
});

const employerResume = (): CandidateProfile => ({
  schemaVersion: CANDIDATE_PROFILE_VERSION,
  basics: { name: "Taro Recruiter", summary: "Recruiter." },
});

const ALL_TOOLS = [
  withdrawFromSelectionTool,
  listProposalOptionsTool,
  proposeJobsTool,
  getProposalTool,
  answerProposalTool,
  expressInterestTool,
  passMatchCardTool,
  listPersonInterestsTool,
  getPatrolDigestTool,
  getConversationTool,
  listEmployerThreadsTool,
  addRefusalTool,
  saveIntentTool,
];

let t: TestDb;
let organizationId: string;
let candidateId: string;
let candidateToken: string;
let employerId: string;
let jobA: string;
let jobB: string;
let jobC: string;
let viewer: ViewerContext;

beforeAll(async () => {
  t = await createTestDb();
});
afterAll(async () => {
  await t.drop();
});

beforeEach(async () => {
  await truncateAll(t.db);
  organizationId = first(
    await t.db.insert(organizations).values({ name: "Proposal Inc." }).returning(),
  ).id;
  viewer = { organizationId, viewerToken: crypto.randomUUID() };
  ({ personId: candidateId } = await createCandidateProfile(t.db, { resume: candidateResume() }));
  candidateToken = first(
    await t.db.select().from(persons).where(eq(persons.id, candidateId)),
  ).subjectToken;
  ({ personId: employerId } = await createCandidateProfile(t.db, { resume: employerResume() }));
  await t.db
    .insert(orgMemberships)
    .values({ organizationId, personId: employerId, role: "member" });
  const publish = async (title: string) => {
    const { jobId } = await createJobPosting(t.db, viewer, { posting: publishablePosting(title) });
    await publishJobPosting(
      t.db,
      viewer,
      { side: "staff", personId: null },
      { jobId, expectedVersion: 1 },
    );
    return jobId;
  };
  jobA = await publish("Role A");
  jobB = await publish("Role B");
  jobC = await publish("Role C");
  // The engine showed the person under job A: the organization may see them.
  await seedEngineExposure(t.db, viewer, { personToken: candidateToken, jobId: jobA });
});

const employerContext = (): ToolContext => ({
  db: t.db,
  viewer,
  credential: { scopes: ["*"], personId: employerId, realm: "employer" },
});
const candidateContext = (): ToolContext => ({
  db: t.db,
  viewer,
  credential: { scopes: ["*"], personId: candidateId, realm: "candidate" },
});

async function connectedClient(ctx: ToolContext) {
  return await connectTools(ALL_TOOLS, ctx);
}

async function call(
  client: Client,
  name: string,
  args: Record<string, unknown>,
): Promise<ToolCallResult> {
  return (await client.callTool({ name, arguments: args })) as ToolCallResult;
}

/** Both faces in one test: the employer proposes, the candidate answers. */
async function bothFaces() {
  const employer = await connectedClient(employerContext());
  const candidate = await connectedClient(candidateContext());
  return {
    employer: employer.client,
    candidate: candidate.client,
    async close() {
      await employer.close();
      await candidate.close();
    },
  };
}

const refusalOf = (result: ToolCallResult) =>
  toolErrorEnvelopeSchema.parse(toolErrorEnvelopeOf(result));

const termsIdOf = (result: ToolCallResult) =>
  (result.structuredContent as { terms: { agreementId: string } }).terms.agreementId;

/** The fold's `(occurredAt, createdAt, id)` order needs distinct instants between two verbs on one pair. */
const tick = () => new Promise((resolve) => setTimeout(resolve, 5));

describe("propose_jobs → get_patrol_digest → get_proposal → answer_proposal (AC3 a)", () => {
  it("3 proposed jobs reach the candidate as three open items of kind match — never an item of kind proposal — each answered on its own until none stands", async () => {
    const { employer, candidate, close } = await bothFaces();
    try {
      const proposed = await call(employer, "propose_jobs", {
        actorPersonId: employerId,
        personToken: candidateToken,
        jobIds: [jobA, jobB, jobC],
      });
      expect(proposed.isError).toBeUndefined();
      expect(proposed.structuredContent).toMatchObject({
        jobs: [
          { jobId: jobA, state: "waiting" },
          { jobId: jobB, state: "waiting" },
          { jobId: jobC, state: "waiting" },
        ],
        threadId: null,
        notificationsPublished: true,
      });
      // ONE proposal_received for the whole proposal.
      expect((await t.db.select().from(notificationDeliveries)).map((d) => d.kind)).toEqual([
        "proposal_received",
      ]);

      // The candidate's patrol digest: no item of kind proposal; one match item per proposed job.
      type Needs = {
        entries: { kind: string; ref: string; url: string; companyName: string }[];
        totalCounts: Record<string, number>;
      };
      const needsOf = async () =>
        (await call(candidate, "get_patrol_digest", { personId: candidateId })).structuredContent
          ?.needs_person as Needs;
      const needs = await needsOf();
      expect(needs.totalCounts.proposal).toBe(0);
      expect(needs.entries.filter((entry) => entry.kind === "proposal")).toEqual([]);
      expect(needs.totalCounts.match).toBe(3);
      const cards = needs.entries.filter((entry) => entry.kind === "match");
      expect(cards.map((entry) => entry.ref).sort()).toEqual([jobA, jobB, jobC].sort());
      for (const card of cards) {
        expect(card.companyName).toBe("Proposal Inc.");
        expect(card.url).toContain(`/search/${card.ref}`);
      }

      // The seat of a company that proposed jobs alone is not found.
      const read = await call(candidate, "get_proposal", { personId: candidateId, organizationId });
      expect(read.isError).toBe(true);
      expect(toolErrorEnvelopeSchema.parse(toolErrorEnvelopeOf(read)).error.code).toBe("not_found");

      // express_interest → mutual with the chat; pass_match_card → the person's pass on the proposal.
      await tick();
      const interested = await call(candidate, "express_interest", {
        actorPersonId: candidateId,
        direction: "person_to_job",
        kind: "interested",
        jobId: jobA,
        note: "I am interested in your infrastructure renewal.",
      });
      expect(interested.isError).toBeUndefined();
      expect(interested.structuredContent).toMatchObject({ mutual: true });
      await tick();
      const passed = await call(candidate, "pass_match_card", {
        personId: candidateId,
        jobId: jobB,
      });
      expect(passed.isError).toBeUndefined();
      const kinds = (await t.db.select().from(notificationDeliveries)).map((d) => d.kind).sort();
      expect(kinds).toEqual(["mutual_interest", "mutual_interest", "proposal_received"]);
      expect((await needsOf()).entries.filter((entry) => entry.kind === "match")).toMatchObject([
        { ref: jobC },
      ]);
      // The pass enters no history: the person's own list shows the verb
      // (own-view), and the company's picker reads "passed — may propose again".
      const mine = await call(candidate, "list_person_interests", { personId: candidateId });
      const entries = mine.structuredContent?.interests as {
        jobId: string;
        mine: { strong?: string };
      }[];
      expect(entries.find((entry) => entry.jobId === jobB)?.mine.strong).toBe("passed");
      const options = await call(employer, "list_proposal_options", {
        actorPersonId: employerId,
        personToken: candidateToken,
      });
      const rows = options.structuredContent?.jobs as {
        jobId: string;
        current: { state: string } | null;
      }[];
      expect(rows.find((row) => row.jobId === jobB)?.current).toMatchObject({ state: "passed" });

      // answer_proposal takes no job: a jobId alone is refused at the input
      // (agreementId is required) and writes nothing — the card is the one door.
      await tick();
      const interestsBefore = await t.db.select().from(interests);
      const byRetiredDoor = await call(candidate, "answer_proposal", {
        personId: candidateId,
        organizationId,
        jobId: jobC,
        answer: "pass",
      });
      expect(byRetiredDoor.isError).toBe(true);
      expect(first(byRetiredDoor.content).text).toContain("agreementId");
      expect(await t.db.select().from(interests)).toEqual(interestsBefore);
      expect((await needsOf()).totalCounts.match).toBe(1);
      const lastCard = await call(candidate, "pass_match_card", {
        personId: candidateId,
        jobId: jobC,
      });
      expect(lastCard.isError).toBeUndefined();
      const after = await needsOf();
      expect(after.totalCounts.match).toBe(0);
      expect(after.totalCounts.proposal).toBe(0);
    } finally {
      await close();
    }
  });
});

function expectMutualWithChatDoor(wire: Record<string, unknown>[]) {
  expect(wire.find((row) => row.jobId === jobB)?.current).toMatchObject({ state: "mutual" });
  const mutualRow = wire.find((row) => row.jobId === jobB)?.current as
    | { threadId?: string }
    | null
    | undefined;
  expect(mutualRow?.threadId).toBeTruthy();
}

describe("parity with the screens' reads (AC3 b)", () => {
  it("list_proposal_options: a job's facts carry the bound staff member's-language occupation names — zh-Hant over an en connection", async () => {
    const sreId = first(
      await t.db
        .insert(occupations)
        .values({
          nameEn: "Site reliability engineer",
          nameJa: "サイト信頼性エンジニア",
          nameZhHans: "网站可靠性工程师",
          nameZhHant: "網站可靠性工程師",
          normalizedAt: new Date(),
        })
        .returning({ id: occupations.id }),
    ).id;
    const { jobId: jobD } = await createJobPosting(t.db, viewer, {
      posting: { ...publishablePosting("Role D"), occupations: [{ id: sreId, name: "SRE" }] },
    });
    await publishJobPosting(
      t.db,
      viewer,
      { side: "staff", personId: null },
      { jobId: jobD, expectedVersion: 1 },
    );
    await setPersonLocale(t.db, { personId: employerId, locale: "zh-Hant" });
    const { client, close } = await connectedClient({ ...employerContext(), locale: "en" });
    try {
      const options = await call(client, "list_proposal_options", {
        actorPersonId: employerId,
        personToken: candidateToken,
      });
      expect(options.isError).toBeUndefined();
      expect(options.structuredContent?.otherPartyText).toEqual({
        fields: ["jobs[].note", "jobs[].facts.occupations[].name"],
        rule: OTHER_PARTY_TEXT_RULE,
      });
      const wire = options.structuredContent?.jobs as {
        jobId: string;
        facts: { occupations?: unknown };
      }[];
      expect(wire.find((row) => row.jobId === jobD)?.facts.occupations).toEqual([
        { id: sreId, name: "網站可靠性工程師" },
      ]);
    } finally {
      await close();
    }
  });

  it("list_proposal_options and get_proposal return the db read models' rows verbatim (ISO dates)", async () => {
    const { employer, candidate, close } = await bothFaces();
    try {
      await recordInterest(
        t.db,
        { organizationId },
        {
          actorToken: candidateToken,
          direction: "person_to_job",
          kind: "interested",
          personToken: candidateToken,
          jobId: jobB,
        },
      );
      await call(employer, "propose_jobs", {
        actorPersonId: employerId,
        personToken: candidateToken,
        jobIds: [jobA, jobB],
      });
      const options = await call(employer, "list_proposal_options", {
        actorPersonId: employerId,
        personToken: candidateToken,
      });
      expect(options.isError).toBeUndefined();
      const direct = await loadProposalOptions(
        t.db,
        { organizationId },
        { side: "staff", personId: employerId },
        { personToken: candidateToken },
      );
      const wire = options.structuredContent?.jobs as Record<string, unknown>[];
      expect(wire.map((row) => row.jobId)).toEqual(direct.map((row) => row.jobId));
      expect(wire.map((row) => (row.current as { state?: string } | null)?.state ?? null)).toEqual(
        direct.map((row) => row.current?.state ?? null),
      );
      // The candidate's note rides the row the same way.
      expect(wire.map((row) => row.note)).toEqual(direct.map((row) => row.note));
      expect(wire.map((row) => (row.origin as { kind?: string } | undefined)?.kind)).toEqual(
        direct.map((row) => row.origin?.kind),
      );
      // Job B was the person's own interested: mutual on the spot, with the chat door.
      expectMutualWithChatDoor(wire);
      expect(wire.find((row) => row.jobId === jobC)?.current).toBeNull();

      // The seat holds terms alone: jobs proposed without terms leave it not found,
      // on the wire and in the db read alike.
      const bare = await call(candidate, "get_proposal", { personId: candidateId, organizationId });
      expect(bare.isError).toBe(true);
      expect(
        await getCandidateProposalForPerson(t.db, { personId: candidateId, organizationId }),
      ).toBeNull();
      await tick();
      await call(employer, "propose_jobs", {
        actorPersonId: employerId,
        personToken: candidateToken,
        jobIds: [],
        terms: true,
      });
      const read = await call(candidate, "get_proposal", { personId: candidateId, organizationId });
      const detail = await getCandidateProposalForPerson(t.db, {
        personId: candidateId,
        organizationId,
      });
      const proposal = read.structuredContent?.proposal as {
        open: boolean;
        waitingSince: string | null;
        terms: { agreementId: string; offeredAt: string; answer: unknown };
      };
      expect(detail).not.toBeNull();
      expect(proposal.open).toBe(detail?.open);
      expect(proposal.waitingSince).toBe(detail?.waitingSince?.toISOString() ?? null);
      expect(proposal).not.toHaveProperty("jobs");
      expect(proposal.terms).toMatchObject({
        agreementId: detail?.terms?.agreementId,
        offeredAt: detail?.terms?.offeredAt.toISOString(),
        answer: null,
      });
    } finally {
      await close();
    }
  });
});

function expectOtherJobsIneligible(options: ToolCallResult) {
  const rows = options.structuredContent?.jobs as { jobId: string; proposable: boolean }[];
  expect(rows.find((row) => row.jobId === jobA)?.proposable).toBe(false);
  expect(rows.find((row) => row.jobId === jobC)?.proposable).toBe(true);
}

async function chatWith(personId: string) {
  return await openThread(t.db, {
    schemaVersion: OPEN_THREAD_INPUT_VERSION,
    organizationId,
    participants: [
      { personId, role: "candidate" },
      { personId: employerId, role: "employer" },
    ],
  });
}

it("keeps a page cursor bound to the original reference and a read scope limited to the picker", async () => {
  const { id: threadId } = await chatWith(candidateId);
  const { call, close } = await connectedClient({
    ...employerContext(),
    credential: { realm: "employer", personId: employerId, scopes: ["intent:read"] },
  });
  try {
    const firstPage = await call("list_proposal_options", { threadId, limit: 1 });
    const cursor = firstPage.structuredContent?.nextCursor;
    expect(typeof cursor).toBe("string");
    expect(
      (await call("list_proposal_options", { threadId, limit: 1, cursor })).isError,
    ).toBeUndefined();
    for (const target of [{ personToken: candidateToken }, { threadId: crypto.randomUUID() }]) {
      const changed = await call("list_proposal_options", { ...target, limit: 1, cursor });
      expect(refusalOf(changed).error).toMatchObject({ reason: "invalid_cursor" });
    }
    const refused = await call("propose_jobs", { threadId, terms: true });
    expect(refusalOf(refused).error).toMatchObject({
      code: "forbidden",
      reason: "insufficient_scope",
    });
    expect(await t.db.select().from(agreements)).toHaveLength(0);
  } finally {
    await close();
  }
});

describe("the gates over the wire (AC3 c, d)", () => {
  it("cannot_propose names the excluded job ids and writes nothing; already_proposed on waiting and mutual; a pass reopens the job", async () => {
    const { employer, candidate, close } = await bothFaces();
    try {
      // An active selection record on job C makes every OTHER job ineligible
      // (the engine's own one-active-pair gate) — the picker says so first.
      await recordInterest(
        t.db,
        { organizationId },
        {
          actorToken: candidateToken,
          direction: "person_to_job",
          kind: "interested",
          personToken: candidateToken,
          jobId: jobC,
        },
      );
      await openCandidacyForTest(t.db, { personId: candidateId, jobId: jobC });
      const options = await call(employer, "list_proposal_options", {
        actorPersonId: employerId,
        personToken: candidateToken,
      });
      expectOtherJobsIneligible(options);
      const before = (await t.db.select().from(interests)).length;
      const refused = await call(employer, "propose_jobs", {
        actorPersonId: employerId,
        personToken: candidateToken,
        jobIds: [jobA, jobC],
      });
      expect(refused.isError).toBe(true);
      const envelope = refusalOf(refused);
      expect(envelope.error).toMatchObject({
        code: "refused",
        reason: "cannot_propose",
        details: { jobIds: [jobA] },
      });
      expect(first(refused.content).text).not.toMatch(/candidacy|selection|record/);
      expect(await t.db.select().from(interests)).toHaveLength(before);

      const { id: threadId } = await chatWith(candidateId);
      expectOtherJobsIneligible(await call(employer, "list_proposal_options", { threadId }));
      const mixed = await call(employer, "propose_jobs", { threadId, jobIds: [jobA, jobC] });
      expect(mixed).toEqual(refused);
      expect(await t.db.select().from(interests)).toHaveLength(before);

      // Job C alone lands (mutual on the spot — the person already said interested).
      const landed = await call(employer, "propose_jobs", {
        actorPersonId: employerId,
        personToken: candidateToken,
        jobIds: [jobC],
      });
      expect(landed.isError).toBeUndefined();
      expect(landed.structuredContent).toMatchObject({ jobs: [{ jobId: jobC, state: "mutual" }] });
      const again = await call(employer, "propose_jobs", {
        actorPersonId: employerId,
        personToken: candidateToken,
        jobIds: [jobC],
      });
      expect(refusalOf(again).error).toMatchObject({
        reason: "already_proposed",
        details: { jobIds: [jobC] },
      });
      // Duplicates are an input refusal, not a write.
      const duplicated = await call(employer, "propose_jobs", {
        actorPersonId: employerId,
        personToken: candidateToken,
        jobIds: [jobC, jobC],
      });
      expect(duplicated.isError).toBe(true);
      expect(first(duplicated.content).text).toContain("distinct");
      void candidate;
    } finally {
      await close();
    }
  });

  it("a person who refused the organization answers the company's connection as a job a condition excludes does: cannot_propose with the job ids, or with the terms when they are proposed alone, the same text, a reason the description names, and nothing that names the refusal", async () => {
    const { employer, candidate, close } = await bothFaces();
    try {
      const added = await call(candidate, "add_refusal", {
        personId: candidateId,
        organizationId,
      });
      expect(added.isError).toBeUndefined();

      // The picker says so first, as for any excluded job.
      const options = await call(employer, "list_proposal_options", {
        actorPersonId: employerId,
        personToken: candidateToken,
      });
      const rows = options.structuredContent?.jobs as { jobId: string; proposable: boolean }[];
      expect(rows.find((row) => row.jobId === jobA)?.proposable).toBe(false);

      const refused = await call(employer, "propose_jobs", {
        actorPersonId: employerId,
        personToken: candidateToken,
        jobIds: [jobA],
      });
      expect(refused.isError).toBe(true);
      const envelope = refusalOf(refused);
      expect(envelope.error).toMatchObject({ code: "refused", reason: "cannot_propose" });
      expect(envelope.error.details).toEqual({ jobIds: [jobA] });

      const termsOnly = await call(employer, "propose_jobs", {
        actorPersonId: employerId,
        personToken: candidateToken,
        terms: true,
      });
      expect(termsOnly.isError).toBe(true);
      expect(refusalOf(termsOnly).error).toMatchObject({
        code: "refused",
        reason: "cannot_propose",
      });
      expect(refusalOf(termsOnly).error.details).toEqual({ jobIds: [], terms: true });
      // A job with the terms: the answer names the job and not the terms.
      const withTerms = await call(employer, "propose_jobs", {
        actorPersonId: employerId,
        personToken: candidateToken,
        jobIds: [jobA],
        terms: true,
      });
      expect(withTerms).toEqual(refused);
      expect(await t.db.select().from(interests)).toHaveLength(0);
      expect(await t.db.select().from(agreements)).toHaveLength(0);

      // The description the company's AI reads names the reason it is
      // answered with, and never the person's refusal.
      const { tools } = await employer.listTools();
      const description = tools.find((tool) => tool.name === "propose_jobs")?.description ?? "";
      expect(description).toContain(envelope.error.reason);
      expect(description).not.toContain("refused_organization");

      // Another person, whom a condition keeps from job A instead (an active
      // selection record on job C): the answer is the same to the letter, so
      // nothing in it tells the two causes apart.
      const { personId: otherId } = await createCandidateProfile(t.db, {
        resume: candidateResume(),
      });
      const otherToken = first(
        await t.db.select().from(persons).where(eq(persons.id, otherId)),
      ).subjectToken;
      await seedEngineExposure(t.db, viewer, { personToken: otherToken, jobId: jobA });
      await recordInterest(
        t.db,
        { organizationId },
        {
          actorToken: otherToken,
          direction: "person_to_job",
          kind: "interested",
          personToken: otherToken,
          jobId: jobC,
        },
      );
      await openCandidacyForTest(t.db, { personId: otherId, jobId: jobC });
      const byCondition = await call(employer, "propose_jobs", {
        actorPersonId: employerId,
        personToken: otherToken,
        jobIds: [jobA],
      });
      expect(refusalOf(byCondition).error).toMatchObject({ reason: "cannot_propose" });
      expect(refused.content).toEqual(byCondition.content);
      expect(refused.structuredContent).toEqual(byCondition.structuredContent);
      const byConditionWithTerms = await call(employer, "propose_jobs", {
        actorPersonId: employerId,
        personToken: otherToken,
        jobIds: [jobA],
        terms: true,
      });
      expect(withTerms).toEqual(byConditionWithTerms);
    } finally {
      await close();
    }
  });

  it("a person the organization may not see refuses pair_not_formed with an empty picker; the person's own interested from search alone admits the proposal (mutual on the spot)", async () => {
    const { employer, close } = await bothFaces();
    try {
      const { personId: strangerId } = await createCandidateProfile(t.db, {
        resume: candidateResume(),
      });
      const strangerToken = first(
        await t.db.select().from(persons).where(eq(persons.id, strangerId)),
      ).subjectToken;
      const empty = await call(employer, "list_proposal_options", {
        actorPersonId: employerId,
        personToken: strangerToken,
      });
      expect(empty.structuredContent).toEqual({
        otherPartyText: {
          fields: ["jobs[].note", "jobs[].facts.occupations[].name"],
          rule: OTHER_PARTY_TEXT_RULE,
        },
        jobs: [],
        terms: null,
        nextCursor: null,
      });
      const unformed = await call(employer, "propose_jobs", {
        actorPersonId: employerId,
        personToken: strangerToken,
        jobIds: [jobA],
      });
      expect(refusalOf(unformed).error).toMatchObject({ reason: "pair_not_formed" });
      expect(await t.db.select().from(interests)).toHaveLength(0);

      // Reading a chat cannot replace a match, an application or a previous proposal.
      const withoutPremise = await createCandidateProfile(t.db, { resume: candidateResume() });
      const { id: threadId } = await chatWith(withoutPremise.personId);
      const byChat = await call(employer, "list_proposal_options", { threadId });
      expect(byChat.structuredContent).toEqual(empty.structuredContent);
      const terms = await call(employer, "propose_jobs", { threadId, terms: true });
      expect(refusalOf(terms).error).toMatchObject({ reason: "pair_not_formed" });
      expect(await t.db.select().from(agreements)).toHaveLength(0);

      // arm-inbound: the stranger says interested to job B from search.
      await recordInterest(
        t.db,
        { organizationId },
        {
          actorToken: strangerToken,
          direction: "person_to_job",
          kind: "interested",
          personToken: strangerToken,
          jobId: jobB,
        },
      );
      await tick();
      const inbound = await call(employer, "propose_jobs", {
        actorPersonId: employerId,
        personToken: strangerToken,
        jobIds: [jobB, jobA],
      });
      expect(inbound.isError).toBeUndefined();
      expect(inbound.structuredContent).toMatchObject({
        jobs: [
          { jobId: jobB, state: "mutual" },
          { jobId: jobA, state: "waiting" },
        ],
      });
      expect(typeof inbound.structuredContent?.threadId).toBe("string");
    } finally {
      await close();
    }
  });
});

describe("a person outside matching takes a new proposal only where they came to the company themselves (ADR-0143, ADR-0165)", () => {
  const OUTSIDE = { mobility: "not_looking", sideJobDesire: "not_open" } as const;

  type Faces = { employer: Client; candidate: Client };

  const propose = (client: Client, what: { jobIds?: string[]; terms?: true }) =>
    call(client, "propose_jobs", {
      actorPersonId: employerId,
      personToken: candidateToken,
      ...what,
    });
  const say = async (client: Client, kind: "interested" | "withdrawn", jobId = jobA) => {
    await tick();
    const said = await call(client, "express_interest", {
      actorPersonId: candidateId,
      direction: "person_to_job",
      kind,
      jobId,
    });
    expect(said.isError).toBeUndefined();
    return said;
  };
  const succeed = async (result: Promise<ToolCallResult>) => {
    const settled = await result;
    expect(settled.isError).toBeUndefined();
    return settled;
  };
  /** The person saves their intentions themselves, as their own AI does. */
  const saveIntentions = async (client: Client, intent: Record<string, string>) => {
    const profile = await getCandidateProfile(t.db, candidateId);
    await succeed(
      call(client, "save_intent", {
        personId: candidateId,
        intent,
        expectedVersion: profile?.version,
      }),
    );
  };
  const pickerOf = async (client: Client) => {
    const options = await succeed(
      call(client, "list_proposal_options", {
        actorPersonId: employerId,
        personToken: candidateToken,
      }),
    );
    const rows = options.structuredContent?.jobs as { jobId: string; proposable: boolean }[];
    expect(rows.map((row) => row.jobId).sort()).toEqual([jobA, jobB, jobC].sort());
    return rows.map((row) => row.proposable);
  };
  const written = async () => ({
    interests: await t.db.select().from(interests),
    agreements: await t.db.select().from(agreements),
    deliveries: await t.db.select().from(notificationDeliveries),
  });
  const mutualOnJobA = async ({ employer, candidate }: Faces) => {
    await succeed(propose(employer, { jobIds: [jobA] }));
    expect((await say(candidate, "interested")).structuredContent).toMatchObject({ mutual: true });
  };
  const openChat = () => findOpenThreadForPair(t.db, { organizationId, personId: candidateId });

  const REFUSED: [string, (faces: Faces) => Promise<void>][] = [
    ["only shown", async () => {}],
    [
      "a proposal waiting",
      async ({ employer }) => {
        await succeed(propose(employer, { jobIds: [jobA] }));
      },
    ],
    [
      "a proposal passed",
      async ({ employer, candidate }) => {
        await succeed(propose(employer, { jobIds: [jobA] }));
        await tick();
        await succeed(call(candidate, "pass_match_card", { personId: candidateId, jobId: jobA }));
      },
    ],
    [
      "a match card standing",
      async () => {
        await t.db.insert(matchCards).values({
          personId: candidateId,
          jobId: jobA,
          organizationId,
          drawnAt: new Date(),
          round: 1,
          position: 0,
        });
      },
    ],
    [
      "their interest withdrawn",
      async ({ candidate }) => {
        await say(candidate, "interested");
        await say(candidate, "withdrawn");
      },
    ],
    [
      "the chat closed after sharing ended",
      async (faces) => {
        await mutualOnJobA(faces);
        const { candidacy } = await openCandidacyForTest(t.db, {
          personId: candidateId,
          jobId: jobA,
        });
        await transitionCandidacy(t.db, staffRecordViewer({ organizationId }), {
          candidacyId: candidacy.id,
          to: "withdrawn",
        });
        const afterGrace = new Date(Date.now() + SHARING_END_GRACE_MS + 60_000);
        expect(await sweepEndedSharing(t.db, { now: () => afterGrace })).toMatchObject({
          closedThreads: 1,
        });
        expect(await openChat()).toBeUndefined();
      },
    ],
  ];

  it.each(REFUSED)(
    "with %s: a job and the terms refuse cannot_propose without a reason, the picker offers no job, and nothing is written",
    async (_state, prepare) => {
      const { employer, candidate, close } = await bothFaces();
      try {
        await prepare({ employer, candidate });
        const cards = await t.db.select().from(matchCards);
        await saveIntentions(candidate, OUTSIDE);
        const before = await written();

        expect(await pickerOf(employer)).toEqual([false, false, false]);
        const job = refusalOf(await propose(employer, { jobIds: [jobB] })).error;
        expect(job).toMatchObject({ code: "refused", reason: "cannot_propose" });
        expect(job.details).toEqual({ jobIds: [jobB] });
        const both = refusalOf(await propose(employer, { jobIds: [jobB], terms: true })).error;
        expect(both).toEqual(job);
        const terms = refusalOf(await propose(employer, { terms: true })).error;
        expect(terms).toMatchObject({ code: "refused", reason: "cannot_propose" });
        expect(terms.details).toEqual({ jobIds: [], terms: true });

        expect(await written()).toEqual(before);
        // The switch closes no card: the row stays as it was and stands on neither side meanwhile.
        expect(await t.db.select().from(matchCards)).toEqual(cards);
      } finally {
        await close();
      }
    },
  );

  it("a proposal that waited before the switch still takes the person's yes and becomes mutual", async () => {
    const { employer, candidate, close } = await bothFaces();
    try {
      await succeed(propose(employer, { jobIds: [jobA] }));
      await saveIntentions(candidate, OUTSIDE);
      expect((await say(candidate, "interested")).structuredContent).toMatchObject({
        mutual: true,
      });
      expect(await openChat()).toBeDefined();
    } finally {
      await close();
    }
  });

  it("terms that waited before the switch still answer already_proposed", async () => {
    const { employer, candidate, close } = await bothFaces();
    try {
      await succeed(propose(employer, { terms: true }));
      await saveIntentions(candidate, OUTSIDE);
      expect(refusalOf(await propose(employer, { terms: true })).error).toMatchObject({
        reason: "already_proposed",
        details: { jobIds: [], terms: true },
      });
    } finally {
      await close();
    }
  });

  it("the intentions stored at the call decide: open to side work alone, a new proposal lands again", async () => {
    const { employer, candidate, close } = await bothFaces();
    try {
      await saveIntentions(candidate, OUTSIDE);
      expect(refusalOf(await propose(employer, { jobIds: [jobB] })).error.reason).toBe(
        "cannot_propose",
      );
      await saveIntentions(candidate, { sideJobDesire: "open" });
      expect(await pickerOf(employer)).toEqual([true, true, true]);
      await succeed(propose(employer, { jobIds: [jobB], terms: true }));
    } finally {
      await close();
    }
  });

  const ACCEPTED: [string, (faces: Faces) => Promise<void>][] = [
    [
      "applied",
      async ({ candidate }) => {
        await say(candidate, "interested");
        await saveIntentions(candidate, OUTSIDE);
      },
    ],
    [
      "applied while outside",
      async ({ candidate }) => {
        await saveIntentions(candidate, OUTSIDE);
        await say(candidate, "interested");
      },
    ],
    [
      "applied to a job the company then declined",
      async ({ employer, candidate }) => {
        await say(candidate, "interested");
        await tick();
        await succeed(
          call(employer, "express_interest", {
            actorPersonId: employerId,
            direction: "job_to_person",
            kind: "declined",
            personToken: candidateToken,
            jobId: jobA,
          }),
        );
        await saveIntentions(candidate, OUTSIDE);
      },
    ],
    [
      "mutual with an open chat",
      async (faces) => {
        await mutualOnJobA(faces);
        await saveIntentions(faces.candidate, OUTSIDE);
        expect(await openChat()).toBeDefined();
      },
    ],
  ];

  it.each(ACCEPTED)("%s: another job and the terms both land", async (_state, prepare) => {
    const { employer, candidate, close } = await bothFaces();
    try {
      await prepare({ employer, candidate });
      expect(await pickerOf(employer)).toEqual([true, true, true]);
      const landed = await succeed(propose(employer, { jobIds: [jobB], terms: true }));
      expect(landed.structuredContent).toMatchObject({
        jobs: [{ jobId: jobB, state: "waiting" }],
        terms: { state: "waiting" },
      });
    } finally {
      await close();
    }
  });

  it("a chat opened by agreed terms: a job lands, and the terms refuse only because they stand", async () => {
    const { employer, candidate, close } = await bothFaces();
    try {
      const agreementId = termsIdOf(await succeed(propose(employer, { terms: true })));
      await tick();
      await succeed(
        call(candidate, "answer_proposal", {
          personId: candidateId,
          organizationId,
          agreementId,
          answer: "interested",
        }),
      );
      await saveIntentions(candidate, OUTSIDE);
      expect(await openChat()).toBeDefined();
      await succeed(propose(employer, { jobIds: [jobB] }));
      expect(refusalOf(await propose(employer, { terms: true })).error.reason).toBe(
        "already_proposed",
      );
    } finally {
      await close();
    }
  });
});

describe("the premise is read as the connection's staff member (ADR-0143, ADR-0149)", () => {
  it("a pair formed only on a job kept to its assignees answers every other connection as a person with no pair; the assignee's connection reads the picker and proposes, and a proposal standing on a job everyone sees counts for every connection", async () => {
    const member = async () => {
      const { personId } = await createCandidateProfile(t.db, { resume: employerResume() });
      await t.db.insert(orgMemberships).values({ organizationId, personId, role: "member" });
      return personId;
    };
    const candidate = async () => {
      const { personId } = await createCandidateProfile(t.db, { resume: candidateResume() });
      return first(await t.db.select().from(persons).where(eq(persons.id, personId))).subjectToken;
    };
    const keeperId = await member();
    const keptJob = async (title: string) => {
      const { jobId } = await createJobPosting(t.db, viewer, {
        posting: publishablePosting(title),
      });
      await publishJobPosting(
        t.db,
        viewer,
        { side: "staff", personId: null },
        { jobId, expectedVersion: 1 },
      );
      await saveJobPeople(t.db, viewer, {
        jobId,
        actorPersonId: null,
        people: { owners: [keeperId], interviewers: [] },
      });
      await setJobAssigneeOnly(t.db, viewer, {
        jobId,
        actorPersonId: keeperId,
        assigneeOnly: true,
      });
      return jobId;
    };
    const held = await keptJob("Role D");
    // A second job kept to its assignee, on which no pair forms.
    const alsoHeld = await keptJob("Role E");
    const shownToken = await candidate();
    const strangerToken = await candidate();
    await seedEngineExposure(t.db, viewer, { personToken: shownToken, jobId: held });

    const connect = (personId: string | null) =>
      connectedClient({
        db: t.db,
        viewer,
        credential: { scopes: ["*"], personId, realm: "employer" },
      });
    const [other, unbound, keeper] = [
      await connect(employerId),
      await connect(null),
      await connect(keeperId),
    ];
    try {
      const answersOf = async (client: Client, personToken: string) => {
        const args = { actorPersonId: employerId, personToken };
        const picker = await call(client, "list_proposal_options", args);
        const jobsOnly = await call(client, "propose_jobs", { ...args, jobIds: [jobA] });
        const termsOnly = await call(client, "propose_jobs", { ...args, jobIds: [], terms: true });
        return {
          picker: picker.structuredContent,
          jobsOnly: refusalOf(jobsOnly).error,
          termsOnly: refusalOf(termsOnly).error,
        };
      };
      for (const client of [other.client, unbound.client]) {
        const none = await answersOf(client, strangerToken);
        expect(none.picker).toEqual({
          otherPartyText: {
            fields: ["jobs[].note", "jobs[].facts.occupations[].name"],
            rule: OTHER_PARTY_TEXT_RULE,
          },
          jobs: [],
          terms: null,
          nextCursor: null,
        });
        expect(none.jobsOnly).toMatchObject({ reason: "pair_not_formed" });
        expect(await answersOf(client, shownToken)).toEqual(none);
      }
      expect(await t.db.select().from(interests)).toHaveLength(0);

      const args = { actorPersonId: keeperId, personToken: shownToken };
      const picker = await call(keeper.client, "list_proposal_options", args);
      expect(
        (picker.structuredContent as { jobs: { jobId: string }[] }).jobs.map((job) => job.jobId),
      ).toEqual(expect.arrayContaining([jobA, held, alsoHeld]));
      expect(picker.structuredContent?.terms).toEqual({ current: null });
      const proposed = await call(keeper.client, "propose_jobs", { ...args, jobIds: [held] });
      expect(proposed.isError).toBeUndefined();
      expect(proposed.structuredContent).toMatchObject({
        jobs: [{ jobId: held, state: "waiting" }],
      });
      // A proposal standing on a job kept to its assignees counts for nobody
      // else — the second one included, where the proposal is the only fact.
      const onAlsoHeld = await call(keeper.client, "propose_jobs", { ...args, jobIds: [alsoHeld] });
      expect(onAlsoHeld.isError).toBeUndefined();
      for (const client of [other.client, unbound.client]) {
        expect(await answersOf(client, shownToken)).toEqual(await answersOf(client, strangerToken));
      }

      // A proposal standing on a job everyone sees counts for every connection
      // that sees it: the picker lists it as waiting, and another job proposes.
      const onOpen = await call(keeper.client, "propose_jobs", { ...args, jobIds: [jobA] });
      expect(onOpen.isError).toBeUndefined();
      for (const client of [other.client, unbound.client]) {
        const read = await call(client, "list_proposal_options", {
          actorPersonId: employerId,
          personToken: shownToken,
        });
        const rows = (
          read.structuredContent as { jobs: { jobId: string; current: { state: string } | null }[] }
        ).jobs;
        expect(rows.map((row) => row.jobId).sort()).toEqual([jobA, jobB, jobC].sort());
        expect(rows.find((row) => row.jobId === jobA)?.current).toMatchObject({ state: "waiting" });
      }
      const another = await call(other.client, "propose_jobs", {
        actorPersonId: employerId,
        personToken: shownToken,
        jobIds: [jobB],
      });
      expect(another.isError).toBeUndefined();
      expect(another.structuredContent).toMatchObject({
        jobs: [{ jobId: jobB, state: "waiting" }],
      });
    } finally {
      await other.close();
      await unbound.close();
      await keeper.close();
    }
  });

  it("the picker's terms row reads the agreement records the connection's staff member holds: terms agreed in the chat of a job kept to its assignees stand for the assignee's connection and leave every other connection's row as it was", async () => {
    const { personId: keeperId } = await createCandidateProfile(t.db, {
      resume: employerResume(),
    });
    await t.db
      .insert(orgMemberships)
      .values({ organizationId, personId: keeperId, role: "member" });
    const { jobId: held } = await createJobPosting(t.db, viewer, {
      posting: publishablePosting("Role D"),
    });
    await publishJobPosting(
      t.db,
      viewer,
      { side: "staff", personId: null },
      { jobId: held, expectedVersion: 1 },
    );
    await saveJobPeople(t.db, viewer, {
      jobId: held,
      actorPersonId: null,
      people: { owners: [keeperId], interviewers: [] },
    });
    await setJobAssigneeOnly(t.db, viewer, {
      jobId: held,
      actorPersonId: keeperId,
      assigneeOnly: true,
    });
    // The person stands on job A for everyone (the suite's seed) and becomes mutual on the held job.
    const keeperToken = first(
      await t.db.select().from(persons).where(eq(persons.id, keeperId)),
    ).subjectToken;
    await reachMutualForTest(t.db, {
      personId: candidateId,
      jobId: held,
      employerToken: keeperToken,
    });
    const room = await findOpenThreadForPair(t.db, { organizationId, personId: candidateId });
    if (room === undefined) throw new Error("the mutual did not open the pair's chat");

    const connect = (personId: string | null) =>
      connectedClient({
        db: t.db,
        viewer,
        credential: { scopes: ["*"], personId, realm: "employer" },
      });
    const [other, unbound, keeper] = [
      await connect(employerId),
      await connect(null),
      await connect(keeperId),
    ];
    try {
      const termsOf = async (client: Client) => {
        const picker = await call(client, "list_proposal_options", {
          actorPersonId: client === keeper.client ? keeperId : employerId,
          personToken: candidateToken,
        });
        expect(picker.isError, first(picker.content).text).toBeUndefined();
        return picker.structuredContent?.terms;
      };
      for (const client of [other.client, unbound.client, keeper.client]) {
        expect(await termsOf(client)).toEqual({ current: null });
      }

      const { agreementId } = await recordAgreement(t.db, viewer, {
        actorPersonId: keeperId,
        threadId: room.id,
      });
      await answerAgreement(t.db, {
        personToken: candidateToken,
        agreementId,
        answer: "proceed",
      });

      expect({
        other: await termsOf(other.client),
        unbound: await termsOf(unbound.client),
      }).toEqual({ other: { current: null }, unbound: { current: null } });
      expect(await termsOf(keeper.client)).toMatchObject({
        current: { state: "mutual", threadId: room.id },
      });
    } finally {
      await other.close();
      await unbound.close();
      await keeper.close();
    }
  });
});

describe("express_interest keeps only the candidate's verbs (AC3 e, AC6)", () => {
  it("the employer's job_to_person × interested refuses kind_direction_mismatch and writes nothing; offered and passed are refused at the input with the tool that owns them", async () => {
    const { employer, candidate, close } = await bothFaces();
    try {
      const legacy = await call(employer, "express_interest", {
        actorPersonId: employerId,
        direction: "job_to_person",
        kind: "interested",
        jobId: jobA,
        personToken: candidateToken,
      });
      expect(legacy.isError).toBe(true);
      expect(refusalOf(legacy).error).toMatchObject({ reason: "kind_direction_mismatch" });
      const offered = await call(employer, "express_interest", {
        actorPersonId: employerId,
        direction: "job_to_person",
        kind: "offered",
        jobId: jobA,
        personToken: candidateToken,
      });
      expect(offered.isError).toBe(true);
      expect(first(offered.content).text).toContain("propose_jobs");
      const passed = await call(candidate, "express_interest", {
        actorPersonId: candidateId,
        direction: "person_to_job",
        kind: "passed",
        jobId: jobA,
      });
      expect(passed.isError).toBe(true);
      expect(first(passed.content).text).toContain("pass_match_card");
      expect(first(passed.content).text).not.toContain("answer_proposal");
      expect(await t.db.select().from(interests)).toHaveLength(0);
      expect(await t.db.select().from(notificationDeliveries)).toHaveLength(0);
    } finally {
      await close();
    }
  });
});

describe("job-independent terms via propose_jobs, get_proposal and answer_proposal with agreementId", () => {
  const termsRow = async (client: Client) => {
    const read = await call(client, "get_proposal", { personId: candidateId, organizationId });
    expect(read.isError).toBeUndefined();
    return read.structuredContent?.proposal as {
      open: boolean;
      waitingSince: string | null;
      terms: {
        agreementId: string;
        offeredAt: string;
        answer: null | { kind: string; at: string; threadId: string | null };
      };
    };
  };
  const proposalCount = async (client: Client) => {
    const digest = await call(client, "get_patrol_digest", { personId: candidateId });
    return (digest.structuredContent as { needs_person: { totalCounts: Record<string, number> } })
      .needs_person.totalCounts.proposal;
  };

  it.each([false, true, undefined])(
    "announces only committed terms with request GPC known off (%s)",
    async (profileGpc) => {
      const calls = await recordSelectionCommits(onTestFinished);
      const { client, close } = await connectedClient({ ...employerContext(), profileGpc });
      try {
        const send = () =>
          call(client, "propose_jobs", {
            actorPersonId: employerId,
            personToken: candidateToken,
            terms: true,
          });
        const result = await send();
        expect(result.isError).toBeUndefined();
        expect((await send()).isError).toBe(true);
        expect(calls).toStrictEqual(
          profileGpc === false
            ? [
                {
                  event: "terms_proposed",
                  personId: candidateId,
                  organizationId,
                  occurrenceId: expect.any(String),
                  agreementId: termsIdOf(result),
                  occurredAt: expect.any(String),
                  rearmed: false,
                },
              ]
            : [],
        );
      } finally {
        await close();
      }
    },
  );

  it("gives the candidate the job refusal message and leaves the terms open after an exclusion", async () => {
    const { employer, candidate, close } = await bothFaces();
    try {
      const proposed = await call(employer, "propose_jobs", {
        actorPersonId: employerId,
        personToken: candidateToken,
        terms: true,
      });
      expect(proposed.isError).toBeUndefined();
      const agreementId = termsIdOf(proposed);
      const pair = { personId: candidateId, organizationId };
      expect((await call(candidate, "add_refusal", pair)).isError).toBeUndefined();
      const refused = await call(candidate, "answer_proposal", {
        ...pair,
        agreementId,
        answer: "interested",
      });
      expect(refused.isError).toBe(true);
      expect(refusalOf(refused).error).toMatchObject({
        code: "refused",
        reason: "refused_organization",
      });
      const job = await call(candidate, "express_interest", {
        actorPersonId: candidateId,
        direction: "person_to_job",
        kind: "interested",
        jobId: jobB,
      });
      expect(refusalOf(job).error.reason).toBe("refused_organization");
      expect(first(refused.content).text).toBe(first(job.content).text);
      expect(await termsRow(candidate)).toMatchObject({
        open: true,
        terms: { agreementId, answer: null },
      });
    } finally {
      await close();
    }
  });

  it("(a) terms alone: ONE proposal_received, one open proposal item, get_proposal's terms row with jobs []; interested → mutual true / state null and a chat whose topic is the agreed terms from birth on both faces; the company is notified", async () => {
    const { employer, candidate, close } = await bothFaces();
    try {
      const proposed = await call(employer, "propose_jobs", {
        actorPersonId: employerId,
        personToken: candidateToken,
        terms: true,
      });
      expect(proposed.isError).toBeUndefined();
      expect(proposed.structuredContent).toMatchObject({
        jobs: [],
        terms: { state: "waiting" },
        threadId: null,
        notificationsPublished: true,
      });
      const agreementId = termsIdOf(proposed);
      expect((await t.db.select().from(notificationDeliveries)).map((d) => d.kind)).toEqual([
        "proposal_received",
      ]);
      expect(await proposalCount(candidate)).toBe(1);
      const before = await termsRow(candidate);
      expect(before).toMatchObject({ open: true, terms: { agreementId, answer: null } });
      expect(Object.keys(before).sort()).toEqual(["companyName", "open", "terms", "waitingSince"]);
      expect(before.waitingSince).toBe(before.terms.offeredAt);

      const interested = await call(candidate, "answer_proposal", {
        personId: candidateId,
        organizationId,
        agreementId,
        answer: "interested",
      });
      expect(interested.isError).toBeUndefined();
      expect(interested.structuredContent).toMatchObject({
        mutual: true,
        notificationsPublished: true,
      });
      expect(Object.keys(interested.structuredContent ?? {}).sort()).toEqual([
        "mutual",
        "notificationsPublished",
        "threadId",
      ]);
      const threadId = interested.structuredContent?.threadId as string;
      expect(typeof threadId).toBe("string");
      const rows = await t.db.select().from(agreements);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ origin: "proposal", answer: "proceed", threadId });
      const topics = await t.db.select().from(threadTopics);
      expect(topics.map((topic) => [topic.kind, topic.ref])).toEqual([["agreement", agreementId]]);

      // Both faces read the chat with the agreed terms as its topic from birth.
      const conversation = (
        await call(candidate, "get_conversation", { personId: candidateId, threadId })
      ).structuredContent?.conversation as { topic: unknown; earlierTopics: unknown[] };
      expect(conversation.topic).toMatchObject({ kind: "agreement", agreementId });
      expect(conversation.earlierTopics).toEqual([]);
      const listed = (await call(employer, "list_employer_threads", {})).structuredContent
        ?.threads as { threadId: string; topic: unknown }[];
      expect(listed.find((entry) => entry.threadId === threadId)?.topic).toMatchObject({
        kind: "agreement",
        agreementId,
      });
      expect((await t.db.select().from(notificationDeliveries)).map((d) => d.kind).sort()).toEqual([
        "agreement_answered",
        "proposal_received",
      ]);
      expect(await t.db.select().from(interests)).toHaveLength(0);
      // Mutual interest without a job uses the default policy for name disclosure.
      const grants = await t.db.select().from(consentRecords);
      expect(grants).toHaveLength(1);
      expect(grants[0]).toMatchObject({
        personToken: candidateToken,
        granteeOrganizationId: organizationId,
        kind: "granted",
        level: "full",
        grantTrigger: "mutual_interest",
      });

      // The seat left the queue; the answered fold still resolves.
      expect(await proposalCount(candidate)).toBe(0);
      const after = await termsRow(candidate);
      expect(after).toMatchObject({
        open: false,
        waitingSince: null,
        terms: { agreementId, answer: { kind: "interested", threadId } },
      });
      // Answered once: no open proposal remains for the row.
      const again = await call(candidate, "answer_proposal", {
        personId: candidateId,
        organizationId,
        agreementId,
        answer: "pass",
      });
      expect(refusalOf(again).error).toMatchObject({ reason: "no_open_proposal" });
      await call(candidate, "withdraw_from_selection", { personId: candidateId, agreementId });
      const target = { actorPersonId: employerId, personToken: candidateToken };
      const options = await call(employer, "list_proposal_options", target);
      expect(options.structuredContent?.terms).toEqual({ current: null });
      const next = termsIdOf(await call(employer, "propose_jobs", { ...target, terms: true }));
      expect(next).not.toBe(agreementId);
      expect(
        (
          await call(candidate, "answer_proposal", {
            personId: candidateId,
            organizationId,
            agreementId: next,
            answer: "interested",
          })
        ).structuredContent,
      ).toMatchObject({ mutual: true, threadId });
    } finally {
      await close();
    }
  });

  it("(b) two jobs and the terms: the item holds the terms row alone and the jobs stand as match items; the terms passed empties the seat while the jobs' cards still stand; the passed terms may be proposed again", async () => {
    const { employer, candidate, close } = await bothFaces();
    try {
      const proposed = await call(employer, "propose_jobs", {
        actorPersonId: employerId,
        personToken: candidateToken,
        jobIds: [jobA, jobB],
        terms: true,
      });
      expect(proposed.isError).toBeUndefined();
      expect(proposed.structuredContent).toMatchObject({
        jobs: [
          { jobId: jobA, state: "waiting" },
          { jobId: jobB, state: "waiting" },
        ],
        terms: { state: "waiting" },
      });
      const agreementId = termsIdOf(proposed);
      expect((await t.db.select().from(notificationDeliveries)).map((d) => d.kind)).toEqual([
        "proposal_received",
      ]);
      expect(await proposalCount(candidate)).toBe(1);
      const item = await termsRow(candidate);
      expect(item).not.toHaveProperty("jobs");
      expect(item.terms.answer).toBeNull();
      const matchRefs = async () => {
        const digest = await call(candidate, "get_patrol_digest", { personId: candidateId });
        const needs = digest.structuredContent?.needs_person as
          | { entries: { kind: string; ref: string }[] }
          | undefined;
        return (needs?.entries ?? [])
          .filter((entry) => entry.kind === "match")
          .map((entry) => entry.ref)
          .sort();
      };
      expect(await matchRefs()).toEqual([jobA, jobB].sort());

      await tick();
      const passed = await call(candidate, "answer_proposal", {
        personId: candidateId,
        organizationId,
        agreementId,
        answer: "pass",
      });
      expect(passed.structuredContent).not.toHaveProperty("state");
      expect(passed.structuredContent).toMatchObject({
        mutual: false,
        threadId: null,
      });
      // The terms answered: the seat leaves the queue although the jobs' cards still stand.
      expect(await proposalCount(candidate)).toBe(0);
      const still = await termsRow(candidate);
      expect(still.open).toBe(false);
      expect(still.terms.answer).toMatchObject({ kind: "passed", threadId: null });
      expect(await matchRefs()).toEqual([jobA, jobB].sort());
      expect((await t.db.select().from(notificationDeliveries)).map((d) => d.kind)).toEqual([
        "proposal_received",
      ]);

      for (const jobId of [jobA, jobB]) {
        await tick();
        expect(
          (await call(candidate, "pass_match_card", { personId: candidateId, jobId })).isError,
        ).toBeUndefined();
      }
      expect(await proposalCount(candidate)).toBe(0);
      expect((await termsRow(candidate)).open).toBe(false);
      expect(await matchRefs()).toEqual([]);

      // The employer's picker reads the pass and may propose the terms again.
      const options = await call(employer, "list_proposal_options", {
        actorPersonId: employerId,
        personToken: candidateToken,
      });
      expect(options.structuredContent?.terms).toMatchObject({ current: { state: "passed" } });
      const again = await call(employer, "propose_jobs", {
        actorPersonId: employerId,
        personToken: candidateToken,
        jobIds: [],
        terms: true,
      });
      expect(again.isError).toBeUndefined();
      expect(await t.db.select().from(agreements)).toHaveLength(2);
      expect(await proposalCount(candidate)).toBe(1);
    } finally {
      await close();
    }
  });

  it("(c) the gates over the wire: already_proposed names the terms (details.terms: true) and writes nothing; pair_not_formed for a person the organization may not see, whose picker has no terms row; jobIds [] without terms, and an answer without agreementId (a jobId alone, or nothing), are input errors that write nothing; a jobId beside the agreementId is dropped", async () => {
    const { employer, candidate, close } = await bothFaces();
    try {
      await call(employer, "propose_jobs", {
        actorPersonId: employerId,
        personToken: candidateToken,
        terms: true,
      });
      const standing = await call(employer, "propose_jobs", {
        actorPersonId: employerId,
        personToken: candidateToken,
        jobIds: [jobA],
        terms: true,
      });
      expect(standing.isError).toBe(true);
      expect(refusalOf(standing).error).toMatchObject({
        code: "refused",
        reason: "already_proposed",
        details: { jobIds: [], terms: true },
      });
      expect(await t.db.select().from(interests)).toHaveLength(0);
      expect(await t.db.select().from(agreements)).toHaveLength(1);
      const picker = await call(employer, "list_proposal_options", {
        actorPersonId: employerId,
        personToken: candidateToken,
      });
      expect(picker.structuredContent?.terms).toMatchObject({ current: { state: "waiting" } });

      // Outside the premise: no terms row, and the proposal refuses.
      const { personId: strangerId } = await createCandidateProfile(t.db, {
        resume: candidateResume(),
      });
      const strangerToken = first(
        await t.db.select().from(persons).where(eq(persons.id, strangerId)),
      ).subjectToken;
      const empty = await call(employer, "list_proposal_options", {
        actorPersonId: employerId,
        personToken: strangerToken,
      });
      expect(empty.structuredContent).toMatchObject({ jobs: [], terms: null });
      const unformed = await call(employer, "propose_jobs", {
        actorPersonId: employerId,
        personToken: strangerToken,
        terms: true,
      });
      expect(refusalOf(unformed).error).toMatchObject({ reason: "pair_not_formed" });
      expect(await t.db.select().from(agreements)).toHaveLength(1);

      // Input errors, not writes.
      const nothing = await call(employer, "propose_jobs", {
        actorPersonId: employerId,
        personToken: candidateToken,
        jobIds: [],
      });
      expect(nothing.isError).toBe(true);
      expect(first(nothing.content).text).toContain("at least one job");
      const agreementId = first(await t.db.select().from(agreements)).id;
      expect(agreementId).toEqual(expect.any(String));
      // jobA stands as an open proposal, so an answer that read jobId would have a row to write.
      const jobProposed = await call(employer, "propose_jobs", {
        actorPersonId: employerId,
        personToken: candidateToken,
        jobIds: [jobA],
      });
      expect(jobProposed.isError).toBeUndefined();
      const interestsBefore = await t.db.select().from(interests);
      expect(interestsBefore.map((row) => [row.jobId, row.kind])).toEqual([[jobA, "offered"]]);
      const jobOnly = await call(candidate, "answer_proposal", {
        personId: candidateId,
        organizationId,
        jobId: jobA,
        answer: "interested",
      });
      expect(jobOnly.isError).toBe(true);
      expect(first(jobOnly.content).text).toContain("agreementId");
      const neither = await call(candidate, "answer_proposal", {
        personId: candidateId,
        organizationId,
        answer: "interested",
      });
      expect(neither.isError).toBe(true);
      expect(first(neither.content).text).toContain("agreementId");
      expect(first(await t.db.select().from(agreements)).answer).toBeNull();
      expect(await t.db.select().from(interests)).toEqual(interestsBefore);
      // A jobId beside the agreementId is an unknown key like any other: it is
      // dropped, the terms row takes the answer, and the job's pair is untouched.
      const both = await call(candidate, "answer_proposal", {
        personId: candidateId,
        organizationId,
        jobId: jobA,
        agreementId,
        answer: "pass",
      });
      expect(both.isError).toBeUndefined();
      expect(first(await t.db.select().from(agreements)).answer).toBe("decline");
      expect(await t.db.select().from(interests)).toEqual(interestsBefore);
    } finally {
      await close();
    }
  });

  it("(d) parity with the screens' reads: list_proposal_options.terms and get_proposal.terms are the db read models' rows verbatim (ISO dates)", async () => {
    const { employer, candidate, close } = await bothFaces();
    try {
      const proposed = await call(employer, "propose_jobs", {
        actorPersonId: employerId,
        personToken: candidateToken,
        jobIds: [jobA],
        terms: true,
      });
      const agreementId = termsIdOf(proposed);
      await tick();
      await call(candidate, "answer_proposal", {
        personId: candidateId,
        organizationId,
        agreementId,
        answer: "interested",
      });
      const options = await call(employer, "list_proposal_options", {
        actorPersonId: employerId,
        personToken: candidateToken,
      });
      const direct = await loadProposalTermsOption(
        t.db,
        { organizationId },
        { side: "staff", personId: employerId },
        { personToken: candidateToken },
      );
      expect(options.structuredContent?.terms).toEqual({
        current: {
          state: direct?.current?.state,
          at: direct?.current?.at.toISOString(),
          threadId: direct?.current?.state === "mutual" ? direct.current.threadId : undefined,
        },
      });
      const detail = await getCandidateProposalForPerson(t.db, {
        personId: candidateId,
        organizationId,
      });
      expect((await termsRow(candidate)).terms).toEqual({
        agreementId: detail?.terms?.agreementId,
        offeredAt: detail?.terms?.offeredAt.toISOString(),
        answer: {
          kind: detail?.terms?.answer?.kind,
          at: detail?.terms?.answer?.at.toISOString(),
          threadId: detail?.terms?.answer?.threadId,
        },
      });
    } finally {
      await close();
    }
  });
});

describe("propose_jobs while the module refuses the organization's proposal", () => {
  // Back to the decided community edition `edition-setup.ts` starts the file
  // from — a bare reset leaves the edition undecided for whatever runs next.
  afterEach(async () => {
    await restoreCommunityEdition();
  });

  /** A fake EE whose gate refuses the proposal alone; the pause it does not. */
  async function loadProposalRefusingGate(): Promise<void> {
    await loadInlineEdition((registry: EditionRegistry) => {
      registry.register(editionMetadataSlot, { name: "test-ee", version: "0.0.0" });
      registry.register(
        organizationRelationshipGateSlot,
        oneRelationshipGate(({ action }) =>
          action === "propose"
            ? {
                accepts: false,
                refusal: { reason: "test_ee_refusal", message: "test-ee refuses this one" },
              }
            : { accepts: true },
        ),
      );
    });
  }

  it("relays the module's refusal of the organization verbatim as the envelope's reason and writes nothing; a candidate who chose the job first is still answered (mutual on the spot)", async () => {
    await loadProposalRefusingGate();
    const { client, close } = await connectedClient(employerContext());
    try {
      const refused = await call(client, "propose_jobs", {
        actorPersonId: employerId,
        personToken: candidateToken,
        jobIds: [jobA],
      });
      expect(refused.isError).toBe(true);
      const envelope = refusalOf(refused);
      expect(envelope.error.code).toBe("refused");
      expect(envelope.error.reason).toBe("test_ee_refusal");
      expect(await t.db.select().from(interests)).toHaveLength(0);

      await recordInterest(t.db, viewer, {
        actorToken: candidateToken,
        direction: "person_to_job",
        kind: "interested",
        personToken: candidateToken,
        jobId: jobB,
        occurredAt: new Date(Date.now() - 60_000),
      });
      const accepted = await call(client, "propose_jobs", {
        actorPersonId: employerId,
        personToken: candidateToken,
        jobIds: [jobB],
      });
      expect(accepted.isError).toBeFalsy();
      expect(accepted.structuredContent).toMatchObject({
        jobs: [{ jobId: jobB, state: "mutual" }],
      });
    } finally {
      await close();
    }
  });

  it.each(["organization", "job"])("a %s pause names the chosen job", async (source) => {
    const gate = oneRelationshipGate(({ includeJobRefusals }) => ({
      ...(includeJobRefusals && {
        jobRefusals: new Map([[jobB, { reason: "stopped_job", message: "Job paused" }]]),
      }),
      accepts: false,
      refusal: {
        reason: "test_ee_refusal",
        message: "test-ee refuses this one",
        ...(source === "organization" && { appliesToChosenJobs: true as const }),
      },
    }));
    await loadInlineEdition((registry: EditionRegistry) => {
      registry.register(editionMetadataSlot, { name: "test-ee", version: "0.0.0" });
      registry.register(organizationRelationshipGateSlot, gate);
    });
    await recordInterest(t.db, viewer, {
      actorToken: candidateToken,
      direction: "person_to_job",
      kind: "interested",
      personToken: candidateToken,
      jobId: jobB,
      occurredAt: new Date(Date.now() - 60_000),
    });
    const { client, close } = await connectedClient(employerContext());
    try {
      const by = { actorPersonId: employerId, personToken: candidateToken };
      const chosen = refusalOf(await call(client, "propose_jobs", { ...by, jobIds: [jobB] }));
      expect(chosen.error).toMatchObject({
        code: "refused",
        reason: source === "organization" ? "test_ee_refusal" : "stopped_job",
        details: { jobIds: [jobB] },
      });
      const before = gate.calls.length;
      const terms = refusalOf(
        await call(client, "propose_jobs", { ...by, jobIds: [], terms: true }),
      );
      expect(terms.error).toMatchObject({ reason: "test_ee_refusal", details: { terms: true } });
      expect(gate.calls).toHaveLength(before + 1);
      expect(gate.calls.at(-1)).not.toHaveProperty("includeJobRefusals");
      expect(typeof (gate.calls.at(-1)?.db as { rollback?: unknown } | undefined)?.rollback).toBe(
        "function",
      );
      expect((await t.db.select().from(interests)).map((row) => row.kind)).toEqual(["interested"]);
    } finally {
      await close();
    }
  });

  it("asks the job's arm from inside the writer's transaction, which rides the question", async () => {
    const gate = oneRelationshipGate(() => ({ accepts: true }));
    await loadInlineEdition((registry: EditionRegistry) => {
      registry.register(editionMetadataSlot, { name: "test-ee", version: "0.0.0" });
      registry.register(organizationRelationshipGateSlot, gate);
    });
    const { client, close } = await connectedClient(employerContext());
    try {
      const accepted = await call(client, "propose_jobs", {
        actorPersonId: employerId,
        personToken: candidateToken,
        jobIds: [jobA],
      });
      expect(accepted.isError).toBeFalsy();
      const jobArm = gate.calls.filter((question) => question.jobId === jobA);
      expect(jobArm).toHaveLength(1);
      expect(typeof (jobArm[0]?.db as { rollback?: unknown } | undefined)?.rollback).toBe(
        "function",
      );
    } finally {
      await close();
    }
  });
});

describe("answer_proposal while the proposing organization is not taking new relationships", () => {
  // The employer's proposal reads the pause seam, so every test here starts from the
  // decided community edition and leaves it that way.
  beforeEach(async () => {
    await restoreCommunityEdition();
  });
  afterEach(async () => {
    await restoreCommunityEdition();
  });

  it("interested refuses { code: refused, reason: job_not_accepting } and leaves the terms row open; pass reads no seam; open again, the same record becomes mutual", async () => {
    const { employer, candidate, close } = await bothFaces();
    try {
      const proposed = await call(employer, "propose_jobs", {
        actorPersonId: employerId,
        personToken: candidateToken,
        terms: true,
      });
      expect(proposed.isError).toBeUndefined();
      const agreementId = termsIdOf(proposed);

      const { asked } = await loadPausedOrganizations((id) => id === organizationId);
      const refused = await call(candidate, "answer_proposal", {
        personId: candidateId,
        organizationId,
        agreementId,
        answer: "interested",
      });
      expect(refused.isError).toBe(true);
      const envelope = refusalOf(refused);
      expect(envelope.error.code).toBe("refused");
      expect(envelope.error.reason).toBe("job_not_accepting");
      expect(asked).toEqual([organizationId]);
      const [row] = await t.db.select().from(agreements);
      expect(row).toMatchObject({ id: agreementId, answer: null, answeredAt: null });
      const stillOpen = await call(candidate, "get_proposal", {
        personId: candidateId,
        organizationId,
      });
      expect(stillOpen.structuredContent?.proposal).toMatchObject({
        open: true,
        terms: { agreementId, answer: null },
      });

      asked.length = 0;
      await loadPausedOrganizations(() => false);
      const again = await call(candidate, "answer_proposal", {
        personId: candidateId,
        organizationId,
        agreementId,
        answer: "interested",
      });
      expect(again.isError).toBeUndefined();
      expect(again.structuredContent).toMatchObject({ mutual: true });
    } finally {
      await close();
    }
  });

  it("pass never reads the seam", async () => {
    const { employer, candidate, close } = await bothFaces();
    try {
      const proposed = await call(employer, "propose_jobs", {
        actorPersonId: employerId,
        personToken: candidateToken,
        terms: true,
      });
      expect(proposed.isError).toBeUndefined();
      const agreementId = termsIdOf(proposed);
      const { asked } = await loadPausedOrganizations(() => true);
      const passed = await call(candidate, "answer_proposal", {
        personId: candidateId,
        organizationId,
        agreementId,
        answer: "pass",
      });
      expect(passed.isError).toBeUndefined();
      expect(passed.structuredContent).toMatchObject({ mutual: false, threadId: null });
      expect(asked).toEqual([]);
    } finally {
      await close();
    }
  });
});

describe("a job that stopped recruiting", () => {
  it("is not proposable and refuses the whole proposal with not_accepting, naming the stopped jobs, whether the person was shown or said interested", async () => {
    // Job A was shown to the person; to job B the person said interested.
    await recordInterest(
      t.db,
      { organizationId },
      {
        actorToken: candidateToken,
        direction: "person_to_job",
        kind: "interested",
        personToken: candidateToken,
        jobId: jobB,
      },
    );
    const { employer, close } = await bothFaces();
    try {
      const target = { actorPersonId: employerId, personToken: candidateToken };
      const proposable = async () => {
        const options = await call(employer, "list_proposal_options", target);
        const rows = options.structuredContent?.jobs as { jobId: string; proposable: boolean }[];
        return rows
          .filter((row) => row.proposable)
          .map((row) => row.jobId)
          .sort();
      };
      const written = async () => ({
        interests: await t.db.select().from(interests),
        chat: await findOpenThreadForPair(t.db, { organizationId, personId: candidateId }),
        notifications: await t.db.select().from(notificationDeliveries),
      });
      expect(await proposable()).toEqual([jobA, jobB, jobC].sort());
      const before = await written();

      for (const state of STOPPED_STATES) {
        for (const jobId of [jobA, jobB]) {
          await setRecruitmentForTest(t.db, { organizationId, jobId }, state);
        }
        expect(await proposable(), state).toEqual([jobC]);
        for (const [jobIds, stopped] of [
          [[jobA], [jobA]],
          [[jobB], [jobB]],
          [[jobC, jobA], [jobA]],
        ]) {
          const refused = await call(employer, "propose_jobs", { ...target, jobIds });
          expect(refusalOf(refused).error, state).toMatchObject({
            code: "refused",
            reason: "not_accepting",
            details: { jobIds: stopped },
          });
        }
      }
      expect(await written()).toEqual(before);

      // A person the company was never shown still meets the premise first.
      const { personId: strangerId } = await createCandidateProfile(t.db, {
        resume: candidateResume(),
      });
      const [stranger] = await t.db.select().from(persons).where(eq(persons.id, strangerId));
      const unformed = await call(employer, "propose_jobs", {
        actorPersonId: employerId,
        personToken: stranger?.subjectToken,
        jobIds: [jobA],
      });
      expect(refusalOf(unformed).error.reason).toBe("pair_not_formed");

      for (const jobId of [jobA, jobB]) {
        await setRecruitmentForTest(t.db, { organizationId, jobId }, "open");
      }
      expect(await proposable()).toEqual([jobA, jobB, jobC].sort());
      const landed = await call(employer, "propose_jobs", { ...target, jobIds: [jobA, jobB] });
      expect(landed.structuredContent).toMatchObject({
        jobs: [
          { jobId: jobA, state: "waiting" },
          { jobId: jobB, state: "mutual" },
        ],
      });
    } finally {
      await close();
    }
  });
});

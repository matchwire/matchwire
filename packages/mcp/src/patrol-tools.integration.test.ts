import { candidateLabels } from "./screen-labels";
import { randomUUID } from "node:crypto";
import {
  candidateStandingDelegations,
  closeDb,
  confirmInterviewSlot,
  consumeStandingDelegation,
  createCandidateProfile,
  delegationConsumptions,
  grantStandingDelegation,
  jobStaffAssignments,
  jobs,
  impressions,
  listFrameConsultationJobs,
  matchCards,
  organizations,
  orgMemberships,
  persons,
  postMessage,
  proposeInterviewSlot,
  proposeJobs,
  recordAgentActivityEventsIfNew,
  fileMaterialRequest,
  recordAgreement,
  recordInterest,
  replaceMatchRankings,
  setMatchCardDraft,
  staffRecordViewer,
  transitionCandidacy,
  upsertCandidateJobAssessment,
} from "@matchwire/db";
import {
  createTestDb,
  first,
  seedEngineExposure,
  seedInterviewSlotForTest,
  type TestDb,
  truncateAll,
  openCandidacyForTest,
} from "@matchwire/db/testing";
import {
  CANDIDATE_PROFILE_VERSION,
  type CandidateProfile,
  JOB_POSTING_VERSION,
  POST_MESSAGE_INPUT_VERSION,
} from "@matchwire/schema";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { ResolvedViewer } from "./auth";
import { createMcpServer } from "./server";
import { toolErrorEnvelopeOf } from "./tool-error";

let t: TestDb;
let previousUrl: string | undefined;
let personId: string;
let personToken: string;
let organizationId: string;

const resume = (name: string): CandidateProfile => ({
  schemaVersion: CANDIDATE_PROFILE_VERSION,
  basics: { name },
  // Disclosing intent: the consumption choke's interlock reads these.
  mobility: "open_to_move",
  openToWork: true,
});

beforeAll(async () => {
  t = await createTestDb();
  previousUrl = process.env.DATABASE_URL;
  process.env.DATABASE_URL = t.url;
  await closeDb();
});

afterAll(async () => {
  await closeDb();
  if (previousUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = previousUrl;
  await t.drop();
});

beforeEach(async () => {
  await truncateAll(t.db);
  organizationId = first(
    await t.db.insert(organizations).values({ name: "Acme Ltd." }).returning(),
  ).id;
  ({ personId } = await createCandidateProfile(t.db, { resume: resume("Hana Patrol") }));
  personToken = first(
    await t.db.select().from(persons).where(eq(persons.id, personId)),
  ).subjectToken;
});

/** The candidate OAuth lane: a person-bound connected agent. */
function connectedClientCredential(): ResolvedViewer {
  return {
    viewer: { viewerToken: personToken },
    scopes: ["*"],
    personId,
    realm: "candidate",
  };
}

interface ToolCallResult {
  isError?: boolean;
  content: { type: string; text: string }[];
  structuredContent?: Record<string, unknown>;
}

/** Run `use` on a fresh production-composed connection for `resolved`. */
async function withClient<T>(
  resolved: ResolvedViewer,
  options: { publicWebUrl?: string },
  use: (client: Client) => Promise<T>,
): Promise<T> {
  const server = createMcpServer(resolved, options);
  const client = new Client({ name: "test-client", version: "0.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    return await use(client);
  } finally {
    await client.close();
    await server.close();
  }
}

/** One call of any candidate tool, as the connected person's AI. */
async function callTool(name: string, args: Record<string, unknown>): Promise<ToolCallResult> {
  return await withClient(
    connectedClientCredential(),
    {},
    async (client) => (await client.callTool({ name, arguments: args })) as ToolCallResult,
  );
}

/** One `get_patrol_digest` call on a fresh production-composed connection for `resolved`. */
async function call(
  resolved: ResolvedViewer,
  args: Record<string, unknown>,
  options: { publicWebUrl?: string } = {},
): Promise<ToolCallResult> {
  return await withClient(
    resolved,
    options,
    async (client) =>
      (await client.callTool({ name: "get_patrol_digest", arguments: args })) as ToolCallResult,
  );
}

const errorOf = (result: ToolCallResult) => toolErrorEnvelopeOf(result)?.error;

interface DigestBundleEntry {
  frameJobs?: { jobId: string; jobTitle: string; companyName: string }[];
  kind: string;
  answerWith: string[];
  ref: string;
  slots?: { slotId: string; startsAt: string; endsAt: string | null }[];
  slotId?: string;
  agreementId?: string;
  ruleKey?: string;
  waitingSince: string;
  companyName: string;
  jobTitle: string | null;
  verb?: string;
  url?: string;
  fit?: Record<string, string>;
  proposal?: { offeredAt: string };
  draft?: string | null;
}

interface Digest {
  on_your_behalf: { entries: Record<string, unknown>[]; hasMore: boolean };
  within_your_permissions: {
    granted_verbs: string[];
    entries: DigestBundleEntry[];
    totalCounts: Record<string, number>;
  };
  needs_person: { entries: DigestBundleEntry[]; totalCounts: Record<string, number> };
  next_cursor: string;
}

const digestOf = (result: ToolCallResult): Digest => {
  expect(result.isError).not.toBe(true);
  expect(result.structuredContent?.screenLabels).toEqual(candidateLabels);
  expect(result.content[0]?.text).toBe(JSON.stringify(result.structuredContent));
  const digest = result.structuredContent as unknown as Digest;
  for (const entry of digest.needs_person.entries) {
    if (entry.kind !== "frame") expect(entry).not.toHaveProperty("frameJobs");
  }
  return digest;
};

async function seedJob(title: string): Promise<string> {
  return first(
    await t.db
      .insert(jobs)
      .values({
        organizationId,
        title,
        posting: {
          schemaVersion: JOB_POSTING_VERSION,
          title,
          description: "Build the marketplace.",
          hiringOrganization: { name: "matchwire" },
        },
        publishedAt: new Date(),
      })
      .returning(),
  ).id;
}

/** An open `slot` seat item: apply, then propose one FUTURE slot. Returns the seat ref (the candidacy). */
async function seedOpenSlotItem(): Promise<string> {
  const jobId = await seedJob("Founding Engineer");
  const { candidacy } = await openCandidacyForTest(t.db, { personId, jobId });
  await proposeInterviewSlot(
    t.db,
    { organizationId },
    {
      candidacyId: candidacy.id,
      startsAt: new Date(Date.now() + 14 * 24 * 60 * 60 * 1000),
    },
  );
  return candidacy.id;
}

/** A staff member of the organization, on its roster as a member. */
async function seedStaff(): Promise<{ id: string; token: string }> {
  const staff = first(
    await t.db
      .insert(persons)
      .values({ name: "Aki Recruiter", resume: resume("Aki Recruiter") })
      .returning(),
  );
  await t.db.insert(orgMemberships).values({ organizationId, personId: staff.id, role: "member" });
  return { id: staff.id, token: staff.subjectToken };
}

/**
 * The person said interested first; the company's proposal of the same job then
 * completes mutual interest and opens the chat. `staff` owns the job, so it holds
 * the company's voice in that chat.
 */
async function seedChatOpenedByTheCompany(
  staff: { id: string; token: string },
  title: string,
): Promise<{ jobId: string; threadId: string }> {
  const jobId = await seedJob(title);
  await t.db
    .insert(jobStaffAssignments)
    .values({ organizationId, jobId, personId: staff.id, role: "owner" });
  await recordInterest(
    t.db,
    { organizationId },
    {
      actorToken: personToken,
      direction: "person_to_job",
      kind: "interested",
      personToken,
      jobId,
      occurredAt: new Date(Date.now() - 60_000),
    },
  );
  const completed = await recordInterest(
    t.db,
    { organizationId },
    {
      actorToken: staff.token,
      direction: "job_to_person",
      kind: "offered",
      personToken,
      jobId,
    },
  );
  expect(completed.outcome?.kind).toBe("mutual_interest");
  const threadId = completed.openedThread?.id;
  if (threadId === undefined) throw new Error("mutual interest opened no chat");
  return { jobId, threadId };
}

/** An open `continue` item: an interview that already took place, with no intent recorded. */
async function seedOpenContinueItem(): Promise<{ candidacyId: string; slotId: string }> {
  const jobId = await seedJob("Site Reliability Engineer");
  const { candidacy } = await openCandidacyForTest(t.db, { personId, jobId });
  await transitionCandidacy(t.db, staffRecordViewer({ organizationId }), {
    candidacyId: candidacy.id,
    to: "interviewing",
  });
  const slot = await seedInterviewSlotForTest(
    t.db,
    { organizationId },
    { candidacyId: candidacy.id, startsAt: new Date(Date.now() - 24 * 60 * 60 * 1000) },
  );
  await confirmInterviewSlot(t.db, { organizationId }, { slotId: slot.id });
  return { candidacyId: candidacy.id, slotId: slot.id };
}

/** Four profile facts that one assessment recorded: more open items of one kind than the default lists. */
async function seedFourFacts(): Promise<void> {
  const jobId = await seedJob("Founding Engineer");
  await upsertCandidateJobAssessment(
    t.db,
    { organizationId },
    {
      personId,
      jobId,
      payload: {
        gaps: ["skills"],
        unanswered: [
          { kind: "requirement", axis: "certification", name: null, sectionId: "certificates" },
          { kind: "requirement", axis: "education", name: null, sectionId: "education" },
          { kind: "requirement", axis: "language", name: null, sectionId: "languages" },
        ],
      },
      inputDigest: "digest-four-facts",
      generatedAt: new Date("2026-01-03T00:00:00Z"),
    },
  );
}

describe("get_patrol_digest bundles", () => {
  it("includes the labels even before the first decision arrives", async () => {
    const digest = digestOf(await call(connectedClientCredential(), { personId }));
    expect(digest.needs_person.entries).toEqual([]);
  });

  it("a connected agent holds no standing permission: granted_verbs stays empty and every open item needs the person — even while the coordinator's slots delegation is live", async () => {
    await seedOpenSlotItem();
    // The coordinator's own grant licenses the coordinator, never the caller.
    await grantStandingDelegation(t.db, { personId, verb: "slots" });

    const digest = digestOf(await call(connectedClientCredential(), { personId }));
    expect(digest.within_your_permissions.granted_verbs).toEqual([]);
    expect(digest.within_your_permissions.entries).toHaveLength(0);
    expect(digest.within_your_permissions.totalCounts).toEqual({});
    // Every kind sits on the needs side exactly once — the split covers the
    // whole vocabulary with nothing on the other side.
    expect(digest.needs_person.totalCounts).toEqual({
      proposal: 0,
      agreement: 0,
      slot: 1,
      continue: 0,
      material: 0,
      frame: 0,
      fact: 0,
      match: 0,
    });
    expect(digest.needs_person.entries).toHaveLength(1);
    expect(digest.needs_person.entries[0]).toMatchObject({
      kind: "slot",
      companyName: "Acme Ltd.",
      jobTitle: "Founding Engineer",
    });
    expect(digest.needs_person.entries[0]?.url).toMatch(/^\/decisions\/slot\/[0-9a-f-]+$/);
    expect(digest.needs_person.entries[0]?.verb).toBeUndefined();
  });

  it("an open item lands in needs_person with its per-kind total and seat url — absolute when the web origin is configured", async () => {
    const candidacyId = await seedOpenSlotItem();

    const relative = digestOf(await call(connectedClientCredential(), { personId }));
    expect(relative.needs_person.totalCounts.slot).toBe(1);
    const relativeByKind = Object.fromEntries(
      relative.needs_person.entries.map((entry) => [entry.kind, entry]),
    );
    expect(relativeByKind.slot?.url).toBe(`/decisions/slot/${candidacyId}`);

    const absolute = digestOf(
      await call(
        connectedClientCredential(),
        { personId },
        {
          publicWebUrl: "https://app.matchwire.example",
        },
      ),
    );
    const absoluteByKind = Object.fromEntries(
      absolute.needs_person.entries.map((entry) => [entry.kind, entry]),
    );
    expect(absoluteByKind.slot?.url).toBe(
      `https://app.matchwire.example/decisions/slot/${candidacyId}`,
    );
  });

  it("the frame consultation rides needs_person off the same top read: entries AND totalCounts, axis-token seat url", async () => {
    // The person's frame: salary ≥ ¥6,000,000/year; three nearby postings sit
    // outside on exactly that axis, so the derived card stands.
    await t.db
      .update(persons)
      .set({
        resume: {
          ...resume("Hana Patrol"),
          desiredSalaries: [{ currency: "JPY", min: 6_000_000, unit: "YEAR" }],
        } as CandidateProfile,
      })
      .where(eq(persons.id, personId));
    const jobIds: string[] = [];
    for (let i = 0; i < 3; i++) {
      jobIds.push(
        first(
          await t.db
            .insert(jobs)
            .values({
              organizationId,
              title: `Salary-out ${i}`,
              posting: {
                schemaVersion: JOB_POSTING_VERSION,
                title: `Salary-out ${i}`,
                description: "Build the marketplace.",
                hiringOrganization: { name: "matchwire" },
                baseSalary: { currency: "JPY", max: 4_000_000, unit: "YEAR" },
              },
              publishedAt: new Date(),
            })
            .returning(),
        ).id,
      );
    }
    await replaceMatchRankings(
      t.db,
      { direction: "person_to_job", sourceId: personId },
      jobIds.map((jobId, rank) => ({
        counterpartId: jobId,
        rank,
        forwardScore: 0.8,
        fusedScore: 0.05,
        rankingCount: 2,
        retrievers: ["dense", "bm25"],
        sections: [{ section: "skills", weight: 0.05, snippet: `evidence ${rank}` }],
        profileVersion: null,
        jobVersion: 1,
        rankerVersion: "content-rrf-v1",
        computedAt: new Date("2026-01-02T00:00:00Z"),
      })),
    );

    const seat = await listFrameConsultationJobs(t.db, { personId, axis: "salary" });
    const result = await call(connectedClientCredential(), { personId });
    const digest = digestOf(result);
    // frame's delegable verb is null, so the card needs the person whatever
    // the credential holds — entries and totalCounts both carry it.
    expect(digest.needs_person.totalCounts.frame).toBe(1);
    const frame = digest.needs_person.entries.find((entry) => entry.kind === "frame");
    expect(frame).toMatchObject({
      kind: "frame",
      answerWith: ["save_conditions", "express_interest", "dismiss_frame_consultation"],
      ref: "salary",
      companyName: "",
      jobTitle: null,
      url: "/decisions/frame/salary",
    });
    expect(seat?.jobs).toHaveLength(3);
    expect(frame?.frameJobs).toEqual(
      seat?.jobs.map(({ jobId, jobTitle, companyName }) => ({ jobId, jobTitle, companyName })),
    );
    const exposures = () =>
      t.db
        .select({
          viewerToken: impressions.viewerToken,
          itemRef: impressions.itemRef,
          rank: impressions.rank,
          rankerVersion: impressions.rankerVersion,
        })
        .from(impressions)
        .where(eq(impressions.surface, "mcp:frame-consult"))
        .orderBy(impressions.rank);
    const shown = jobIds.map((itemRef, rank) => ({
      viewerToken: personToken,
      itemRef,
      rank,
      rankerVersion: "content-rrf-v1",
    }));
    expect(await exposures()).toEqual(shown);
    const again = digestOf(await call(connectedClientCredential(), { personId }));
    expect(again.needs_person.entries.find((entry) => entry.kind === "frame")).toEqual(frame);
    expect(await exposures()).toEqual(shown.flatMap((row) => [row, row]));
    expect(result.structuredContent?.otherPartyText).toMatchObject({
      fields: expect.arrayContaining([
        "needs_person.entries[].frameJobs[].jobTitle",
        "needs_person.entries[].frameJobs[].companyName",
      ]),
    });
    expect(first(result.content).text).toBe(JSON.stringify(result.structuredContent));
    expect(digest.within_your_permissions.totalCounts.frame).toBeUndefined();
  });

  it("a standing profile fact rides needs_person off the same top read: ref = the fact's identifier, url encoded, totalCounts.fact", async () => {
    // The person lists TypeScript with no proficiency; one published posting recorded the
    // empty desired-salary slot and, in the same read, the missing level.
    await t.db
      .update(persons)
      .set({
        resume: {
          ...resume("Hana Patrol"),
          skills: [{ name: "TypeScript" }],
        } as CandidateProfile,
      })
      .where(eq(persons.id, personId));
    const jobId = await seedJob("Founding Engineer");
    await upsertCandidateJobAssessment(
      t.db,
      { organizationId },
      {
        personId,
        jobId,
        payload: {
          gaps: ["salary_desire"],
          unanswered: [
            {
              kind: "requirement",
              axis: "skill_proficiency",
              name: "TypeScript",
              sectionId: "proficiency",
            },
          ],
        },
        inputDigest: "digest-fact",
        generatedAt: new Date("2026-01-03T00:00:00Z"),
      },
    );

    const digest = digestOf(await call(connectedClientCredential(), { personId }));
    // fact's delegable verb is null: the person's own call, listed with its seat url.
    expect(digest.needs_person.totalCounts.fact).toBe(2);
    const facts = digest.needs_person.entries.filter((entry) => entry.kind === "fact");
    expect(facts).toHaveLength(2);
    expect(facts).toContainEqual({
      kind: "fact",
      answerWith: ["update_candidate_profile", "dismiss_suggestion"],
      ref: "desiredSalary",
      ruleKey: "desired_salary_empty",
      waitingSince: "2026-01-03T00:00:00.000Z",
      companyName: "",
      jobTitle: null,
      url: "/decisions/fact/desiredSalary",
    });
    expect(facts).toContainEqual(
      expect.objectContaining({
        kind: "fact",
        ref: "proficiency:typescript",
        url: "/decisions/fact/proficiency%3Atypescript",
      }),
    );
    for (const [publicWebUrl, prefix] of [
      ["ftp://operator.example", ""],
      [" https://operator.example/base?x#y ", "https://operator.example"],
    ] as const) {
      const configured = digestOf(
        await call(connectedClientCredential(), { personId }, { publicWebUrl }),
      );
      expect(
        configured.needs_person.entries.find((entry) => entry.ref === "proficiency:typescript")
          ?.url,
      ).toBe(`${prefix}/decisions/fact/proficiency%3Atypescript`);
    }
    expect(digest.within_your_permissions.totalCounts.fact).toBeUndefined();
  });

  it("four facts one run recorded at ONE instant ride in the fact vocabulary's priority order — the home's three, skills first and certificates hidden", async () => {
    // The nightly run's norm: one assessment stamps every fact it records with one instant.
    const jobId = await seedJob("Founding Engineer");
    await upsertCandidateJobAssessment(
      t.db,
      { organizationId },
      {
        personId,
        jobId,
        payload: {
          gaps: ["skills"],
          unanswered: [
            { kind: "requirement", axis: "certification", name: null, sectionId: "certificates" },
            { kind: "requirement", axis: "education", name: null, sectionId: "education" },
            { kind: "requirement", axis: "language", name: null, sectionId: "languages" },
          ],
        },
        inputDigest: "digest-four-facts",
        generatedAt: new Date("2026-01-03T00:00:00Z"),
      },
    );

    const digest = digestOf(await call(connectedClientCredential(), { personId }));
    expect(digest.needs_person.totalCounts.fact).toBe(4);
    const facts = digest.needs_person.entries.filter((entry) => entry.kind === "fact");
    expect(new Set(facts.map((entry) => entry.waitingSince))).toEqual(
      new Set(["2026-01-03T00:00:00.000Z"]),
    );
    expect(facts.map((entry) => entry.ref)).toEqual(["skills", "languages", "education"]);
  });
});

describe("get_patrol_digest — the match cards", () => {
  it("the first patrol read draws the round: needs_person carries kind match with ref = the job, the job page as url (absolute when the origin is configured), the four-axis fit, and totalCounts.match", async () => {
    // An eligible person (material + a work location, in matching) with one
    // published job whose conditions the scan recorded as matched.
    await t.db
      .update(persons)
      .set({
        resume: {
          ...resume("Hana Patrol"),
          work: [{ name: "Current Employer Ltd.", position: "SRE" }],
          desiredLocations: ["JP-13"],
          desiredSalaries: [{ currency: "JPY", min: 6_000_000, unit: "YEAR" }],
        } as CandidateProfile,
      })
      .where(eq(persons.id, personId));
    const jobId = first(
      await t.db
        .insert(jobs)
        .values({
          organizationId,
          title: "SRE",
          posting: {
            schemaVersion: JOB_POSTING_VERSION,
            title: "SRE",
            description: "Run the platform.",
            hiringOrganization: { name: "Aoba Instruments Ltd." },
            jobLocation: "JP-27",
            baseSalary: { currency: "JPY", min: 8_000_000, max: 11_000_000, unit: "YEAR" },
            remote: "hybrid",
          },
          publishedAt: new Date("2026-09-01T00:00:00Z"),
        })
        .returning(),
    ).id;
    await recordAgentActivityEventsIfNew(t.db, { organizationId }, [
      { personId, kind: "frame_matched", jobId, provenance: "inferred" },
    ]);

    const digest = digestOf(await call(connectedClientCredential(), { personId }));
    expect(digest.needs_person.totalCounts.match).toBe(1);
    const matches = digest.needs_person.entries.filter((entry) => entry.kind === "match");
    expect(matches).toEqual([
      expect.objectContaining({
        kind: "match",
        answerWith: ["express_interest", "pass_match_card"],
        ref: jobId,
        companyName: "Acme Ltd.",
        jobTitle: "SRE",
        url: `/search/${jobId}`,
        fit: { salary: "fit", workstyle: "fit", occupation: "none", location: "out" },
        draft: null,
      }),
    ]);
    // No other kind carries a fit or a draft.
    expect(
      digest.needs_person.entries.filter(
        (entry) => entry.kind !== "match" && ("fit" in entry || "draft" in entry),
      ),
    ).toEqual([]);
    expect(digest.within_your_permissions.totalCounts.match).toBeUndefined();

    // Once prepared, the draft rides the entry for the agent to use, edit or ignore.
    expect(
      await setMatchCardDraft(t.db, {
        personId,
        jobId,
        draft: "I am interested in your infrastructure.",
      }),
    ).toBe(true);
    const withDraft = digestOf(await call(connectedClientCredential(), { personId }));
    expect(withDraft.needs_person.entries.find((entry) => entry.kind === "match")?.draft).toBe(
      "I am interested in your infrastructure.",
    );

    const absolute = digestOf(
      await call(
        connectedClientCredential(),
        { personId },
        { publicWebUrl: "https://app.matchwire.test" },
      ),
    );
    expect(absolute.needs_person.entries.find((entry) => entry.kind === "match")?.url).toBe(
      `https://app.matchwire.test/search/${jobId}`,
    );
  });
});

describe("get_patrol_digest — the company's proposal on a match item", () => {
  it("a proposed job rides kind match with proposal.offeredAt — on the round's own card and on a card the proposal stood up — a plain card carries no proposal key, and kind proposal holds no job", async () => {
    await t.db
      .update(persons)
      .set({
        resume: {
          ...resume("Hana Patrol"),
          work: [{ name: "Current Employer Ltd.", position: "SRE" }],
          desiredLocations: ["JP-13"],
        } as CandidateProfile,
      })
      .where(eq(persons.id, personId));
    const personToken = first(
      await t.db
        .select({ subjectToken: persons.subjectToken })
        .from(persons)
        .where(eq(persons.id, personId)),
    ).subjectToken;
    const plain = await seedJob("Plain match");
    const arrived = await seedJob("Proposed on the round card");
    const outside = await seedJob("Proposed outside the round");
    const drawnAt = new Date(Date.now() - 60 * 60_000);
    await t.db.insert(matchCards).values([
      { personId, jobId: plain, organizationId, drawnAt, round: 1, position: 0 },
      { personId, jobId: arrived, organizationId, drawnAt, round: 1, position: 1 },
    ]);
    const offeredAt = new Date(Date.now() - 30 * 60_000);
    for (const jobId of [arrived, outside]) {
      await seedEngineExposure(t.db, { organizationId }, { personToken, jobId });
      await recordInterest(
        t.db,
        { organizationId },
        {
          actorToken: randomUUID(),
          direction: "job_to_person",
          kind: "offered",
          personToken,
          jobId,
          occurredAt: offeredAt,
        },
      );
    }

    const digest = digestOf(await call(connectedClientCredential(), { personId }));
    expect(digest.needs_person.totalCounts.match).toBe(3);
    expect(digest.needs_person.totalCounts.proposal).toBe(0);
    const matches = digest.needs_person.entries.filter((entry) => entry.kind === "match");
    // One arrival order across the digest (oldest first): the round's draw, then the proposal.
    expect(matches.map((entry) => [entry.ref, entry.proposal ?? null])).toEqual([
      [plain, null],
      [arrived, { offeredAt: offeredAt.toISOString() }],
      [outside, { offeredAt: offeredAt.toISOString() }],
    ]);
    expect(matches.find((entry) => entry.ref === plain)).not.toHaveProperty("proposal");
    expect(matches.find((entry) => entry.ref === outside)).toMatchObject({
      waitingSince: offeredAt.toISOString(),
      url: `/search/${outside}`,
      draft: null,
    });
    expect(
      digest.needs_person.entries.filter((entry) => entry.kind !== "match" && "proposal" in entry),
    ).toEqual([]);
  });
});

describe("get_patrol_digest ledger + cursor", () => {
  /** The contract's entry keys (`get_patrol_digest.v2.json` `required`) — identity, not a subset. */
  const ENTRY_KEYS = ["jobTitle", "occurredAt", "organizationName", "toolName", "verb"];

  it("on_your_behalf carries the coordinator's passes as five-field entries, keeps a historical connected-client row verb-less, and the cursor hands back only what happened since", async () => {
    const jobId = await seedJob("Founding Engineer");
    // A row a connected client wrote before connected agents lost their
    // delegation seat: raw fixture INSERT (the append-only log
    // forbids only UPDATE/DELETE) — no live choke can mint it any more, and
    // its grant row never existed, so it reads verb-less.
    await t.db.insert(delegationConsumptions).values({
      organizationId,
      provenance: "observed",
      delegationId: randomUUID(),
      personToken,
      jobId,
      toolName: "express_interest",
      occurredAt: new Date(Date.now() - 60 * 60 * 1000),
    });

    const before = digestOf(await call(connectedClientCredential(), { personId }));
    expect(before.on_your_behalf.hasMore).toBe(false);
    expect(before.on_your_behalf.entries).toHaveLength(1);
    expect(before.on_your_behalf.entries[0]).toMatchObject({
      verb: null,
      toolName: "express_interest",
      organizationName: "Acme Ltd.",
      jobTitle: "Founding Engineer",
    });
    expect(Object.keys(before.on_your_behalf.entries[0] ?? {}).sort()).toEqual(ENTRY_KEYS);
    expect(typeof before.next_cursor).toBe("string");

    // The coordinator's slot answer — the one live pass.
    await grantStandingDelegation(t.db, { personId, verb: "slots" });
    const consumed = await consumeStandingDelegation(
      t.db,
      { organizationId },
      {
        personToken,
        jobId,
        toolName: "respond_interview_slot",
        verb: "slots",
      },
    );
    expect(consumed).not.toBeNull();

    const since = digestOf(
      await call(connectedClientCredential(), { personId, cursor: before.next_cursor }),
    );
    expect(since.on_your_behalf.entries).toHaveLength(1);
    expect(since.on_your_behalf.entries[0]).toMatchObject({
      verb: "slots",
      toolName: "respond_interview_slot",
      organizationName: "Acme Ltd.",
      jobTitle: "Founding Engineer",
    });
    expect(Object.keys(since.on_your_behalf.entries[0] ?? {}).sort()).toEqual(ENTRY_KEYS);
  });

  it("a malformed cursor refuses with the central invalid_cursor envelope", async () => {
    const result = await call(connectedClientCredential(), {
      personId,
      cursor: "not-a-cursor",
    });
    expect(result.isError).toBe(true);
    expect(errorOf(result)).toMatchObject({ code: "refused", reason: "invalid_cursor" });
  });
});

describe("get_patrol_digest boundaries", () => {
  it("a digest read leaves consumption and delegation row counts unchanged", async () => {
    await seedOpenSlotItem();
    await grantStandingDelegation(t.db, { personId, verb: "slots" });
    const countRows = async () => ({
      consumptions: (await t.db.select().from(delegationConsumptions)).length,
      delegations: (await t.db.select().from(candidateStandingDelegations)).length,
    });
    const before = await countRows();
    const digest = digestOf(await call(connectedClientCredential(), { personId }));
    expect(digest.needs_person.totalCounts.slot).toBe(1);
    expect(await countRows()).toEqual(before);
  });
});

describe("get_patrol_digest — how many open items a call lists", () => {
  it("lists three of four open items of one kind with the total 4, lists four with perKind 4, refuses a perKind outside 1..50 or not whole, and its description says the same", async () => {
    await seedFourFacts();

    const byDefault = digestOf(await call(connectedClientCredential(), { personId }));
    const listedByDefault = byDefault.needs_person.entries.filter((entry) => entry.kind === "fact");
    expect(listedByDefault).toHaveLength(3);
    expect(byDefault.needs_person.totalCounts.fact).toBe(4);

    const asked = digestOf(await call(connectedClientCredential(), { personId, perKind: 4 }));
    expect(asked.needs_person.entries.filter((entry) => entry.kind === "fact")).toHaveLength(4);
    expect(asked.needs_person.totalCounts.fact).toBe(4);

    for (const perKind of [51, 0, 2.5]) {
      const refused = await call(connectedClientCredential(), { personId, perKind });
      expect(refused.isError, `perKind ${perKind}`).toBe(true);
      expect(refused.content[0]?.text, `perKind ${perKind}`).toContain("Input validation error");
    }

    // The text the AI is given, held against what the read just did.
    const tool = await withClient(connectedClientCredential(), {}, async (client) => {
      let cursor: string | undefined;
      do {
        const page = await client.listTools(cursor === undefined ? undefined : { cursor });
        const found = page.tools.find((listed) => listed.name === "get_patrol_digest");
        if (found !== undefined) return found;
        cursor = page.nextCursor;
      } while (cursor !== undefined);
      throw new Error("get_patrol_digest is not on the candidate listing");
    });
    const description = tool.description ?? "";
    for (const name of [
      "perKind",
      "totalCounts",
      "answerWith",
      "list_notification_deliveries",
      "list_conversations",
    ]) {
      expect(description, `the description names ${name}`).toContain(name);
    }
    expect(description).toContain(`(${listedByDefault.length} unless you ask`);
    const cursorText =
      (tool.inputSchema.properties as Record<string, { description?: string }> | undefined)?.cursor
        ?.description ?? "";
    expect(cursorText).toContain("next_cursor");
    // The two claims this tool once made and that no other check would miss: that the bundle
    // lists all open items, and a cursor field under a name the output does not have.
    expect(description).not.toContain("every open item");
    expect(cursorText).not.toContain("nextCursor");
  });
});

describe("get_patrol_digest — an open item is enough to answer it", () => {
  it("a slot, a continue, a proposal and a fact item each carry the ids of an answering tool, and that tool accepts them", async () => {
    const slotCandidacyId = await seedOpenSlotItem();
    const interviewed = await seedOpenContinueItem();
    const staff = await seedStaff();
    // The company found the person through one of its jobs and proposes terms with no job.
    const exposedJobId = await seedJob("Shown to the company");
    await seedEngineExposure(t.db, { organizationId }, { personToken, jobId: exposedJobId });
    const proposed = await proposeJobs(
      t.db,
      { organizationId },
      { actorToken: staff.token, personToken, jobIds: [], terms: true },
    );
    expect(proposed.terms).not.toBeNull();
    await seedFourFacts();

    const digest = digestOf(await call(connectedClientCredential(), { personId }));
    const itemOf = (kind: string, ref?: string): DigestBundleEntry => {
      const item = digest.needs_person.entries.find(
        (entry) => entry.kind === kind && (ref === undefined || entry.ref === ref),
      );
      if (item === undefined) throw new Error(`no open item of kind ${kind}`);
      return item;
    };
    const answer = async (item: DigestBundleEntry, args: Record<string, unknown>) => {
      const tool = item.answerWith[0];
      if (tool === undefined) throw new Error(`the ${item.kind} item names no tool`);
      const result = await callTool(tool, { personId, ...args });
      expect(result.isError, `${tool}: ${result.content[0]?.text}`).not.toBe(true);
      return result;
    };

    const slot = itemOf("slot", slotCandidacyId);
    expect(slot.answerWith).toEqual(["respond_interview_slot"]);
    expect(slot.slots).toHaveLength(1);
    await answer(slot, { slotId: slot.slots?.[0]?.slotId, response: "accepted" });

    const interview = itemOf("continue");
    expect(interview.answerWith).toEqual(["record_interview_intent"]);
    expect(interview).toMatchObject({ ref: interviewed.candidacyId, slotId: interviewed.slotId });
    await answer(interview, {
      candidacyId: interview.ref,
      slotId: interview.slotId,
      verdict: "continue",
    });

    const terms = itemOf("proposal");
    expect(terms.answerWith).toEqual(["answer_proposal"]);
    expect(terms).toMatchObject({ ref: organizationId, agreementId: proposed.terms?.agreementId });
    await answer(terms, {
      organizationId: terms.ref,
      agreementId: terms.agreementId,
      answer: "pass",
    });

    // A fact is written with the person's own words, so the tool that takes only ids
    // is the second one: it sets the request aside.
    const fact = itemOf("fact", "skills");
    expect(fact.answerWith).toEqual(["update_candidate_profile", "dismiss_suggestion"]);
    expect(typeof fact.ruleKey).toBe("string");
    const dismissed = await callTool("dismiss_suggestion", {
      personId,
      ruleKey: fact.ruleKey,
      sourceRef: fact.ref,
      kind: "later",
    });
    expect(dismissed.isError, dismissed.content[0]?.text).not.toBe(true);

    // The four added ids appear on their own kind only.
    for (const entry of digest.needs_person.entries) {
      expect("slots" in entry, `${entry.kind} slots`).toBe(entry.kind === "slot");
      expect("slotId" in entry, `${entry.kind} slotId`).toBe(entry.kind === "continue");
      expect("agreementId" in entry, `${entry.kind} agreementId`).toBe(entry.kind === "proposal");
      expect("ruleKey" in entry, `${entry.kind} ruleKey`).toBe(entry.kind === "fact");
    }

    // Each answer settled its item: the next read lists none of the four.
    const after = digestOf(await call(connectedClientCredential(), { personId }));
    expect(after.needs_person.totalCounts).toMatchObject({ slot: 0, continue: 0, proposal: 0 });
    expect(after.needs_person.entries.find((entry) => entry.ref === "skills")).toBeUndefined();
  });

  it("an agreement item and a material item name their answering tools", async () => {
    const staff = await seedStaff();
    const { jobId, threadId } = await seedChatOpenedByTheCompany(staff, "Platform Engineer");
    await openCandidacyForTest(t.db, { personId, jobId });
    await fileMaterialRequest(
      t.db,
      { organizationId },
      { jobId, personId, kind: "portfolio" },
      staff.id,
    );
    await recordAgreement(t.db, { organizationId }, { actorPersonId: staff.id, threadId });

    const digest = digestOf(await call(connectedClientCredential(), { personId }));
    const toolsOf = (kind: string) =>
      digest.needs_person.entries.find((entry) => entry.kind === kind)?.answerWith;
    expect(toolsOf("agreement")).toEqual(["answer_agreement"]);
    expect(toolsOf("material")).toEqual(["share_material", "decline_material_request"]);
  });
});

describe("the return-visit routine: three reads", () => {
  interface Delivery {
    kind: string;
    occurredAt: string;
  }
  const deliveriesSince = async (since?: string): Promise<Delivery[]> => {
    const result = await callTool("list_notification_deliveries", {
      limit: 50,
      ...(since !== undefined && { since }),
    });
    expect(result.isError).not.toBe(true);
    return (result.structuredContent as { deliveries: Delivery[] }).deliveries;
  };

  it("the digest lists none of a chat that opened, a company's message and a confirmed interview; the notification feed and the chat list show all three", async () => {
    const staff = await seedStaff();
    // Before the first run: the company proposed two other jobs an hour apart, so the feed
    // holds a row older than the newest one.
    for (const [title, minutesAgo] of [
      ["Earliest proposal", 120],
      ["Earlier proposal", 60],
    ] as const) {
      const earlierJobId = await seedJob(title);
      await seedEngineExposure(t.db, { organizationId }, { personToken, jobId: earlierJobId });
      await recordInterest(
        t.db,
        { organizationId },
        {
          actorToken: staff.token,
          direction: "job_to_person",
          kind: "offered",
          personToken,
          jobId: earlierJobId,
          occurredAt: new Date(Date.now() - minutesAgo * 60_000),
        },
      );
    }

    // The first run: the digest, then the feed. The AI keeps the cursor and the newest instant.
    const firstRun = digestOf(await call(connectedClientCredential(), { personId }));
    const seen = await deliveriesSince();
    expect(seen.map((delivery) => delivery.kind)).toContain("proposal_received");
    const newestSeen = seen[0]?.occurredAt;
    expect(typeof newestSeen).toBe("string");

    // Between the runs the company acts three times.
    const { jobId, threadId } = await seedChatOpenedByTheCompany(staff, "Platform Engineer");
    await postMessage(
      t.db,
      {
        schemaVersion: POST_MESSAGE_INPUT_VERSION,
        threadId,
        senderPersonId: staff.id,
        body: "Could we talk on Thursday?",
      },
      "employer",
    );
    const { candidacy } = await openCandidacyForTest(t.db, { personId, jobId });
    const slot = await proposeInterviewSlot(
      t.db,
      { organizationId },
      {
        candidacyId: candidacy.id,
        startsAt: new Date(Date.now() + 14 * 24 * 60 * 60 * 1000),
      },
    );
    await confirmInterviewSlot(t.db, { organizationId }, { slotId: slot.id });

    // The second run, first read: the digest holds what it held before, and nothing more.
    const secondRun = digestOf(
      await call(connectedClientCredential(), { personId, cursor: firstRun.next_cursor }),
    );
    expect(secondRun.on_your_behalf.entries).toEqual([]);
    // What waits on the person is the digest's own subject: with the interview arranged,
    // matchwire asks the person for the two contacts the company needs for it. None of the
    // company's three acts is an entry.
    expect(secondRun.needs_person.entries.filter((entry) => entry.kind !== "material")).toEqual(
      firstRun.needs_person.entries,
    );
    expect(firstRun.needs_person.totalCounts.material).toBe(0);
    expect(secondRun.needs_person.totalCounts.material).toBe(2);
    expect(JSON.stringify(secondRun)).not.toContain(jobId);
    expect(JSON.stringify(secondRun)).not.toContain(threadId);
    expect(JSON.stringify(secondRun)).not.toContain(candidacy.id);

    // Second read: the feed from the newest instant seen names all three.
    const sinceNewestSeen = await deliveriesSince(newestSeen);
    const happened = sinceNewestSeen.map((delivery) => delivery.kind);
    // `since` is honoured: nothing older than the instant comes back, and the row that was
    // older on the first run is left out.
    const instant = Date.parse(newestSeen as string);
    expect(sinceNewestSeen.every((delivery) => Date.parse(delivery.occurredAt) >= instant)).toBe(
      true,
    );
    expect(seen.some((delivery) => Date.parse(delivery.occurredAt) < instant)).toBe(true);
    expect(happened).toEqual(
      expect.arrayContaining(["mutual_interest", "message_received", "interview_schedule_updated"]),
    );

    // Third read: the chat, with the company's message as its latest.
    const listed = await callTool("list_conversations", { personId });
    expect(listed.isError).not.toBe(true);
    const conversations = (
      listed.structuredContent as { conversations: { threadId: string; snippet: string | null }[] }
    ).conversations;
    expect(conversations.map((conversation) => conversation.threadId)).toEqual([threadId]);
    expect(conversations[0]?.snippet).toBe("Could we talk on Thursday?");
  });
});

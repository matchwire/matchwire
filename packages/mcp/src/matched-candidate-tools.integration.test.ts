import { recordProfileReturns } from "./testing/anonymous-profiles";
import {
  closeDb,
  createCandidateProfile,
  createJobPosting,
  getOccupationNames,
  getCandidateProfilesByTokens,
  occupations,
  impressions,
  listRecentMatchExposurePairs,
  listStandingMatchCards,
  matchCards,
  saveJobBrief,
  upsertJobFitReport,
  matchDeclines,
  organizations,
  orgMemberships,
  persons,
  publishJobPosting,
  setPersonLocale,
  recordInterest,
} from "@matchwire/db";
import { createTestDb, first, type TestDb, truncateAll } from "@matchwire/db/testing";
import {
  CANDIDATE_PROFILE_VERSION,
  type CandidateProfile,
  FIT_EXPOSURE_SURFACES,
  JOB_FIT_REJUDGE_TASK,
  type ViewerContext,
} from "@matchwire/schema";
import type { Client } from "@modelcontextprotocol/client";
import { eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { passMatchCardTool } from "./interest-tools";
import { listMatchedCandidatesTool, passMatchedCandidateTool } from "./matched-candidate-tools";
import { proposeJobsTool } from "./proposal-tools";
import {
  connectTools,
  publishablePosting,
  type ToolCallResult,
} from "./testing/confidential-job-world";
import { loadPausedOrganizations, restoreCommunityEdition } from "./testing/paused-organizations";
import type { ToolContext } from "./tool";
import { toolErrorEnvelopeSchema, toolErrorEnvelopeOf } from "./tool-error";
import { OTHER_PARTY_TEXT_RULE } from "./other-party-text";

const candidateResume = (name: string): CandidateProfile => ({
  schemaVersion: CANDIDATE_PROFILE_VERSION,
  basics: { name, summary: "Eight years in SRE." },
  work: [{ name: "Acme", position: "SRE", provenance: "provided" }],
  desiredLocations: ["JP-13"],
  desiredSalaries: [{ currency: "JPY", min: 6_000_000, unit: "YEAR" }],
  skills: [{ name: "TypeScript", provenance: "provided" }],
  mobility: "open_to_move",
  openToWork: true,
});

vi.mock("@matchwire/db", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@matchwire/db")>();
  return {
    ...actual,
    getOccupationNames: vi.fn(actual.getOccupationNames),
    getCandidateProfilesByTokens: vi.fn(actual.getCandidateProfilesByTokens),
  };
});

const ALL_TOOLS = [
  listMatchedCandidatesTool,
  passMatchedCandidateTool,
  proposeJobsTool,
  passMatchCardTool,
];

let t: TestDb;
let viewer: ViewerContext;
let organizationId: string;
let candidateId: string;
let candidateToken: string;
let employerId: string;
let jobId: string;

beforeAll(async () => {
  t = await createTestDb();
});
afterAll(async () => {
  await t.drop();
  await closeDb();
});
beforeEach(async () => {
  await truncateAll(t.db);
  organizationId = first(
    await t.db.insert(organizations).values({ name: "matched organization" }).returning(),
  ).id;
  viewer = { organizationId, viewerToken: crypto.randomUUID() };
  ({ personId: candidateId } = await createCandidateProfile(t.db, {
    resume: candidateResume("Hana Smith"),
  }));
  candidateToken = first(
    await t.db.select().from(persons).where(eq(persons.id, candidateId)),
  ).subjectToken;
  ({ personId: employerId } = await createCandidateProfile(t.db, {
    resume: { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name: "Taro Recruiter" } },
  }));
  await t.db
    .insert(orgMemberships)
    .values({ organizationId, personId: employerId, role: "member" });
  ({ jobId } = await createJobPosting(t.db, viewer, {
    posting: publishablePosting("Founding Engineer"),
  }));
  await publishJobPosting(
    t.db,
    viewer,
    { side: "staff", personId: null },
    { jobId, expectedVersion: 1 },
  );
});

function gateContext(realm: "employer" | "candidate" = "employer"): ToolContext {
  return { db: t.db, viewer, credential: { scopes: ["*"], personId: null, realm } };
}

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

async function seedCard(personId = candidateId): Promise<string> {
  return first(
    await t.db
      .insert(matchCards)
      .values({ personId, jobId, organizationId, round: 1, position: 0 })
      .returning({ id: matchCards.id }),
  ).id;
}

const listOutput = z.object(listMatchedCandidatesTool.outputSchema);
const passOutput = z.object(passMatchedCandidateTool.outputSchema);

describe("list_matched_candidates carries the staff member's-language occupation names", () => {
  /** One vocabulary row with a distinct name per language: the answer's name tells the reader's language apart. */
  const NAMES = {
    nameEn: "Site reliability engineer",
    nameJa: "サイト信頼性エンジニア",
    nameZhHans: "网站可靠性工程师",
    nameZhHant: "網站可靠性工程師",
  };
  async function seedSreRow(): Promise<string> {
    return first(
      await t.db
        .insert(occupations)
        .values({ ...NAMES, normalizedAt: new Date() })
        .returning({ id: occupations.id }),
    ).id;
  }

  it("a zh-Hant staff member over an en connection reads the zh-Hant column on every anonymous profile, the vocabulary read once for the page (AC-3, AC-6)", async () => {
    const sreId = await seedSreRow();
    const desires = [{ id: sreId, name: "SRE" }];
    await t.db
      .update(persons)
      .set({ resume: { ...candidateResume("Hana Smith"), desiredOccupations: desires } })
      .where(eq(persons.id, candidateId));
    await seedCard();
    const { personId: searcherId } = await createCandidateProfile(t.db, {
      resume: { ...candidateResume("Kito Search"), desiredOccupations: desires },
    });
    const searcherToken = first(
      await t.db.select().from(persons).where(eq(persons.id, searcherId)),
    ).subjectToken;
    await recordInterest(
      t.db,
      { organizationId },
      {
        actorToken: searcherToken,
        direction: "person_to_job",
        kind: "interested",
        personToken: searcherToken,
        jobId,
      },
    );
    await setPersonLocale(t.db, { personId: employerId, locale: "zh-Hant" });
    const { client, close } = await connectedClient({
      db: t.db,
      viewer,
      credential: { scopes: ["*"], personId: employerId, realm: "employer" },
      locale: "en",
    });
    try {
      vi.mocked(getOccupationNames).mockClear();
      const result = await call(client, "list_matched_candidates", {
        actorPersonId: employerId,
        jobId,
      });
      expect(result.isError).toBeUndefined();
      const output = listOutput.parse(result.structuredContent);
      expect(output.candidates).toHaveLength(2);
      for (const entry of output.candidates) {
        if (entry.person.kind !== "anonymous")
          throw new Error("fixture: expected the anonymous arm");
        expect(entry.person.profile.desiredOccupations).toEqual([
          { id: sreId, name: "網站可靠性工程師" },
        ]);
      }
      expect(getOccupationNames).toHaveBeenCalledTimes(1);
    } finally {
      await close();
    }
  });
});

describe("list_matched_candidates", () => {
  it("returns the seam's set — the engine's card with origin matched and the four-axis fit, then the search origin with its note — anonymous under no grant, and records the engine row's exposure under mcp:matched-candidates", async () => {
    const calls = await recordProfileReturns();
    const cardId = await seedCard();
    const { personId: searcherId } = await createCandidateProfile(t.db, {
      resume: candidateResume("Kito Search"),
    });
    const searcherToken = first(
      await t.db.select().from(persons).where(eq(persons.id, searcherId)),
    ).subjectToken;
    const interested = await recordInterest(
      t.db,
      { organizationId },
      {
        actorToken: searcherToken,
        direction: "person_to_job",
        kind: "interested",
        personToken: searcherToken,
        jobId,
        note: "I am interested in your infrastructure.",
      },
    );
    const { client, close } = await connectedClient({ ...gateContext(), profileGpc: false });
    try {
      const result = await call(client, "list_matched_candidates", {
        actorPersonId: employerId,
        jobId,
      });
      expect(result.isError).toBeUndefined();
      const output = listOutput.parse(result.structuredContent);
      expect(output.candidates.map((entry) => [entry.ref, entry.personToken])).toEqual([
        [cardId, candidateToken],
        [interested.interest.id, searcherToken],
      ]);
      expect(calls).toEqual(
        [candidateToken, searcherToken].map((personToken) => ({
          channel: "mcp",
          surface: "list_matched_candidates",
          personToken,
          organizationId,
          occurredAt: expect.any(String),
        })),
      );
      const [card, searcher] = output.candidates;
      expect(card).toMatchObject({
        person: { kind: "anonymous" },
        origin: { kind: "matched" },
        fit: { salary: "fit", location: "fit" },
        interestedAt: null,
        note: null,
      });
      expect(card?.drawnAt).toEqual(expect.any(String));
      expect(searcher).toMatchObject({
        origin: { kind: "expressed_interest" },
        note: "I am interested in your infrastructure.",
        interestedAt: null,
        drawnAt: null,
      });
      // The anonymous projection carries no PII block and no intent.
      if (card?.person.kind !== "anonymous") throw new Error("fixture");
      expect("basics" in card.person.profile).toBe(false);
      // Exposure: the engine row alone, under the MCP surface.
      const exposed = await t.db.select().from(impressions);
      expect(exposed.map((row) => [row.surface, row.itemRef])).toEqual([
        ["mcp:matched-candidates", candidateToken],
      ]);
      // A job outside the organization reads one empty page; an unknown actor
      // is refused by the roster fence before the handler (subject_not_member).
      const foreign = listOutput.parse(
        (
          await call(client, "list_matched_candidates", {
            actorPersonId: employerId,
            jobId: crypto.randomUUID(),
          })
        ).structuredContent,
      );
      expect(foreign.candidates).toEqual([]);
      await recordInterest(
        t.db,
        { organizationId },
        {
          actorToken: candidateToken,
          direction: "person_to_job",
          kind: "interested",
          personToken: candidateToken,
          jobId,
        },
      );
      const read = async () =>
        listOutput.parse(
          (await call(client, "list_matched_candidates", { actorPersonId: employerId, jobId }))
            .structuredContent,
        );
      const afterInterest = await read();
      expect(afterInterest.candidates[0]?.interestedAt).toEqual(expect.any(String));
      expect(calls.slice(2)).toMatchObject([
        { personToken: candidateToken },
        { personToken: searcherToken },
      ]);
      vi.mocked(getCandidateProfilesByTokens).mockResolvedValueOnce([]);
      expect((await read()).candidates).toEqual([]);
      expect(calls).toHaveLength(4);
      const unknownActor = await call(client, "list_matched_candidates", {
        actorPersonId: crypto.randomUUID(),
        jobId,
      });
      expect(unknownActor.isError).toBe(true);
      expect(toolErrorEnvelopeSchema.parse(toolErrorEnvelopeOf(unknownActor)).error.code).toBe(
        "forbidden",
      );
    } finally {
      await close();
    }
  });

  it("the candidate's profile, name and note reach the company's agent behind the mark that names them", async () => {
    await seedCard();
    const { client, close } = await connectedClient(gateContext());
    try {
      const result = await call(client, "list_matched_candidates", {
        actorPersonId: employerId,
        jobId,
      });
      expect(result.isError).toBeUndefined();
      const structured = result.structuredContent as Record<string, unknown>;
      expect(Object.keys(structured)[0]).toBe("otherPartyText");
      expect(structured.otherPartyText).toEqual({
        fields: ["candidates[].person.name", "candidates[].person.profile", "candidates[].note"],
        rule: OTHER_PARTY_TEXT_RULE,
      });
      expect(listOutput.parse(structured).candidates).toHaveLength(1);
    } finally {
      await close();
    }
  });

  it("holds a candidate's fresh interest on a judgeable job until its fit report row exists, then lists it on the next call", async () => {
    await saveJobBrief(
      t.db,
      { organizationId },
      {
        jobId,
        brief: {
          meetCriteria: "Meet candidates who can explain design decisions",
          declineCriteria: null,
        },
      },
    );
    const { personId: searcherId } = await createCandidateProfile(t.db, {
      resume: candidateResume("Kito Search"),
    });
    const searcherToken = first(
      await t.db.select().from(persons).where(eq(persons.id, searcherId)),
    ).subjectToken;
    const interested = await recordInterest(
      t.db,
      { organizationId },
      {
        actorToken: searcherToken,
        direction: "person_to_job",
        kind: "interested",
        personToken: searcherToken,
        jobId,
      },
    );
    const { client, close } = await connectedClient(gateContext());
    try {
      const held = listOutput.parse(
        (await call(client, "list_matched_candidates", { actorPersonId: employerId, jobId }))
          .structuredContent,
      );
      expect(held.candidates).toEqual([]);
      expect(await t.db.select().from(impressions)).toHaveLength(0);

      await upsertJobFitReport(
        t.db,
        { organizationId },
        {
          jobId,
          personId: searcherId,
          payload: {
            briefVersion: 1,
            profileVersion: null,
            disclosureLevel: "anonymous",
            judgments: [
              {
                criterionId: "meet-1",
                verdict: "supports",
                evidence: { text: "Evidence." },
              },
            ],
            reading: "positive",
          },
          inputDigest: "fit-digest",
          modelId: "test-model",
        },
      );

      const delivered = listOutput.parse(
        (await call(client, "list_matched_candidates", { actorPersonId: employerId, jobId }))
          .structuredContent,
      );
      expect(delivered.candidates.map((entry) => [entry.ref, entry.personToken])).toEqual([
        [interested.interest.id, searcherToken],
      ]);
      expect(delivered.candidates[0]).toMatchObject({ origin: { kind: "expressed_interest" } });
    } finally {
      await close();
    }
  });

  it("records the exposure of exactly the page it returns — one row per page, the next page's row on the next call (ADR-0072)", async () => {
    const firstCard = await seedCard();
    const { personId: otherId } = await createCandidateProfile(t.db, {
      resume: candidateResume("Second person"),
    });
    const secondCard = await seedCard(otherId);
    const { client, close } = await connectedClient(gateContext());
    try {
      const page1 = listOutput.parse(
        (
          await call(client, "list_matched_candidates", {
            actorPersonId: employerId,
            jobId,
            limit: 1,
          })
        ).structuredContent,
      );
      expect(page1.candidates.map((entry) => entry.ref)).toEqual([firstCard]);
      expect(page1.nextCursor).not.toBeNull();
      expect((await t.db.select().from(impressions)).map((row) => row.itemRef)).toEqual([
        candidateToken,
      ]);
      const page2 = listOutput.parse(
        (
          await call(client, "list_matched_candidates", {
            actorPersonId: employerId,
            jobId,
            limit: 1,
            cursor: page1.nextCursor,
          })
        ).structuredContent,
      );
      expect(page2.candidates.map((entry) => entry.ref)).toEqual([secondCard]);
      expect(await t.db.select().from(impressions)).toHaveLength(2);
    } finally {
      await close();
    }
  });

  it("the slice it returns enters the fit scan: the job's re-judge is enqueued and only the returned pair is in the scan universe — the pair past the page and a job never read are not", async () => {
    await seedCard();
    const { personId: otherId } = await createCandidateProfile(t.db, {
      resume: candidateResume("Second person"),
    });
    await seedCard(otherId);
    // A second published job with a standing card the representative AI never reads.
    const { jobId: unreadJobId } = await createJobPosting(t.db, viewer, {
      posting: publishablePosting("Founding Engineer"),
    });
    await publishJobPosting(
      t.db,
      viewer,
      { side: "staff", personId: null },
      { jobId: unreadJobId, expectedVersion: 1 },
    );
    await t.db
      .insert(matchCards)
      .values({ personId: candidateId, jobId: unreadJobId, organizationId, round: 1, position: 1 });
    await t.db.execute(sql`DELETE FROM graphile_worker._private_jobs`);
    const calls = await recordProfileReturns();
    const { client, close } = await connectedClient({ ...gateContext(), profileGpc: false });
    try {
      const page = listOutput.parse(
        (
          await call(client, "list_matched_candidates", {
            actorPersonId: employerId,
            jobId,
            limit: 1,
          })
        ).structuredContent,
      );
      expect(page.candidates).toHaveLength(1);
      expect(calls).toMatchObject([{ personToken: page.candidates[0]?.personToken }]);
      expect(page.nextCursor).not.toBeNull();
    } finally {
      await close();
    }

    const pending = await t.db.execute(
      sql`SELECT j.payload
          FROM graphile_worker._private_jobs j
          JOIN graphile_worker._private_tasks tasks ON tasks.id = j.task_id
          WHERE tasks.identifier = ${JOB_FIT_REJUDGE_TASK}`,
    );
    expect(pending.rows.map((row) => row.payload)).toEqual([{ organizationId, jobId }]);
    // The re-judge reads the scan's own universe: the returned pair, nothing else.
    expect(
      await listRecentMatchExposurePairs(
        t.db,
        { organizationId },
        {
          surfaces: FIT_EXPOSURE_SURFACES,
          since: new Date(Date.now() - 60 * 60 * 1000),
          limit: 10,
        },
      ),
    ).toEqual([{ personId: candidateId, jobId }]);
  });
});

describe("list_matched_candidates while the edition accepts no new relationship", () => {
  // Back to the lane's decided community edition for the suites that follow.
  afterEach(restoreCommunityEdition);

  it("answers empty with the module's reason as emptyReason.code — not a refusal — and reads nothing, so nothing is exposed; once the module accepts again the same call carries the card and no emptyReason key", async () => {
    await seedCard();
    await loadPausedOrganizations(() => true);
    const { client, close } = await connectedClient(gateContext());
    try {
      const refused = await call(client, "list_matched_candidates", {
        actorPersonId: employerId,
        jobId,
      });
      expect(refused.isError).toBeUndefined();
      expect(listOutput.parse(refused.structuredContent)).toEqual({
        candidates: [],
        nextCursor: null,
        emptyReason: { code: "test_ee_refusal" },
      });
      expect(await t.db.select().from(impressions)).toHaveLength(0);

      // The module accepts again: no stored state, the next read is today's.
      await loadPausedOrganizations(() => false);
      const open = await call(client, "list_matched_candidates", {
        actorPersonId: employerId,
        jobId,
      });
      expect(Object.keys(open.structuredContent as object).sort()).toEqual([
        "candidates",
        "nextCursor",
        "otherPartyText",
      ]);
      const openOutput = listOutput.parse(open.structuredContent);
      expect(openOutput.candidates.map((entry) => entry.personToken)).toEqual([candidateToken]);
      expect(await t.db.select().from(impressions)).toHaveLength(1);
    } finally {
      await close();
    }
  });

  it("community (no gate registered): the answer's keys are candidates and nextCursor alone — emptyReason never appears", async () => {
    await seedCard();
    const { client, close } = await connectedClient(gateContext());
    try {
      const answer = await call(client, "list_matched_candidates", {
        actorPersonId: employerId,
        jobId,
      });
      expect(answer.isError).toBeUndefined();
      expect(Object.keys(answer.structuredContent as object).sort()).toEqual([
        "candidates",
        "nextCursor",
        "otherPartyText",
      ]);
      expect(listOutput.parse(answer.structuredContent).candidates).toHaveLength(1);
    } finally {
      await close();
    }
  });
});

describe("pass_matched_candidate", () => {
  it("writes one decline, a second call refuses no_open_card, and an unknown personToken is not_found (AC8)", async () => {
    await seedCard();
    expect(await listStandingMatchCards(t.db, { personId: candidateId })).toHaveLength(1);
    const { client, close } = await connectedClient(gateContext());
    try {
      const passed = await call(client, "pass_matched_candidate", {
        actorPersonId: employerId,
        jobId,
        personToken: candidateToken,
      });
      expect(passed.isError).toBeUndefined();
      const output = passOutput.parse(passed.structuredContent);
      expect(output).toMatchObject({ jobId, personToken: candidateToken });

      const again = await call(client, "pass_matched_candidate", {
        actorPersonId: employerId,
        jobId,
        personToken: candidateToken,
      });
      expect(again.isError).toBe(true);
      expect(toolErrorEnvelopeSchema.parse(toolErrorEnvelopeOf(again)).error.reason).toBe(
        "no_open_card",
      );
      const unknownPerson = await call(client, "pass_matched_candidate", {
        actorPersonId: employerId,
        jobId,
        personToken: crypto.randomUUID(),
      });
      expect(toolErrorEnvelopeSchema.parse(toolErrorEnvelopeOf(unknownPerson)).error.code).toBe(
        "not_found",
      );
      expect(await t.db.select().from(matchDeclines)).toHaveLength(1);
    } finally {
      await close();
    }
  });
});

import { recordProfileReturns } from "./testing/anonymous-profiles";
import {
  recordInterest,
  orgMemberships,
  saveJobPeople,
  setJobAssigneeOnly,
  createCandidateProfile,
  createJobPosting,
  endSelection,
  interests,
  jobs,
  occupations,
  listInterestLensForPerson,
  listPairOriginsForJob,
  listPersonMatchCards,
  matchCards,
  matchOutcomes,
  notificationDeliveries,
  organizations,
  persons,
  publishJobPosting,
  setPersonLocale,
  addCandidateRefusal,
} from "@matchwire/db";
import {
  createTestDb,
  first,
  queueBehindPairLock,
  reachMutualForTest,
  seedEngineExposure,
  type TestDb,
  truncateAll,
} from "@matchwire/db/testing";
import {
  CANDIDATE_PROFILE_VERSION,
  type CandidateProfile,
  type ViewerContext,
} from "@matchwire/schema";
import type { Client } from "@modelcontextprotocol/client";
import {
  type EditionRegistry,
  editionMetadataSlot,
  organizationRelationshipGateSlot,
} from "@matchwire/edition";
import { loadInlineEdition, oneRelationshipGate } from "@matchwire/edition/testing";
import { eq, inArray } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  annotateInterestTool,
  expressInterestTool,
  listJobInterestsTool,
  listPersonInterestsTool,
  passMatchCardTool,
  saveIntentTool,
} from "./interest-tools";
import { updateCandidateProfileTool } from "./profile-tools";
import { proposeJobsTool } from "./proposal-tools";
import {
  connectTools,
  publishablePosting,
  type ToolCallResult,
} from "./testing/confidential-job-world";
import { expectInvalidCursorRefusal, expectPagedWalk } from "./testing/page-walk";
import { loadPausedOrganizations, restoreCommunityEdition } from "./testing/paused-organizations";
import type { ToolContext } from "./tool";
import { toolErrorEnvelopeSchema, toolErrorEnvelopeOf } from "./tool-error";
import { OTHER_PARTY_TEXT_RULE } from "./other-party-text";

/**
 * One step run right after the tool's own check has read the job, before its
 * write: the record a concurrent writer removes in between. Set per test, run
 * once, and empty otherwise, so every other call reads straight through.
 */
const afterTheCheck = vi.hoisted(() => ({ run: null as (() => Promise<void>) | null }));

vi.mock("@matchwire/db", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@matchwire/db")>();
  return {
    ...actual,
    getJobPosting: async (...args: Parameters<typeof actual.getJobPosting>) => {
      const found = await actual.getJobPosting(...args);
      const step = afterTheCheck.run;
      afterTheCheck.run = null;
      await step?.();
      return found;
    },
  };
});

/**
 * With a real database, the five intent/interest tools preserve their choke-point behavior:
 * `express_interest` and `save_intent` are candidate writes decided by the
 * credential alone (the employer arm of `express_interest` additionally
 * passes only while the job is published), `annotate_interest` is the weak
 * verb that is structurally private (ADR-0084), and the two pair reads
 * observe exactly the web reveal. The reindex enqueue rides the choke
 * point's own transaction, leaving no transport-side pairing to observe here.
 */

/** The one refusal for a pair ref nobody can see, as the employer's connection reads it. */
const NO_SUCH_REF = "no such person or job in this organization";
/** The same refusal on the person's own connection: a candidate belongs to no organization. */
const NO_SUCH_REF_FOR_THE_PERSON = "no such person or job";

const candidateResume = (overrides: Partial<CandidateProfile> = {}): CandidateProfile => ({
  schemaVersion: CANDIDATE_PROFILE_VERSION,
  basics: { name: "Hana Smith", summary: "Eight years in SRE." },
  // Match-ready (structured material, a desired location, an intention): the proposal's
  // eligibility gate is the engine's own predicate.
  work: [{ name: "Acme", position: "SRE", provenance: "provided" }],
  desiredLocations: ["JP-13"],
  skills: [{ name: "TypeScript", provenance: "provided" }],
  mobility: "open_to_move",
  sideJobDesire: "open",
  openToWork: true,
  // clock-free: the disclosure panel round-trips a preferred start date without consulting the clock
  availability: { earliestStartDate: "2026-10-01", weeklyHours: 40 },
  ...overrides,
});

const employerResume = (): CandidateProfile => ({
  schemaVersion: CANDIDATE_PROFILE_VERSION,
  basics: { name: "Taro Recruiter", summary: "Recruiter." },
});

const ALL_TOOLS = [
  expressInterestTool,
  proposeJobsTool,
  annotateInterestTool,
  saveIntentTool,
  listPersonInterestsTool,
  listJobInterestsTool,
  passMatchCardTool,
  updateCandidateProfileTool, // The profile editor continues from save_intent's version.
];

let t: TestDb;
let viewer: ViewerContext;
let organizationId: string;
let candidateId: string;
let candidateToken: string;
let employerId: string;
let employerToken: string;
let jobId: string;

beforeAll(async () => {
  t = await createTestDb();
});

afterAll(async () => {
  await t.drop();
});

beforeEach(async () => {
  afterTheCheck.run = null;
  await truncateAll(t.db);
  organizationId = first(
    await t.db.insert(organizations).values({ name: "interest organization" }).returning(),
  ).id;
  viewer = { organizationId, viewerToken: crypto.randomUUID() };
  ({ personId: candidateId } = await createCandidateProfile(t.db, {
    resume: candidateResume(),
  }));
  candidateToken = first(
    await t.db.select().from(persons).where(eq(persons.id, candidateId)),
  ).subjectToken;
  ({ personId: employerId } = await createCandidateProfile(t.db, {
    resume: employerResume(),
  }));
  employerToken = first(
    await t.db.select().from(persons).where(eq(persons.id, employerId)),
  ).subjectToken;
  // The employer-side actor is on the organization's roster: the `job_to_person`
  // arm refuses an actor who is not.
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

function gateContext(): ToolContext {
  return {
    db: t.db,
    viewer,
    credential: { scopes: ["*"], personId: null, realm: "employer" },
  };
}

/** The candidate arm: the person's own verbs ride this face, on a connection bound to the person. */
function candidateGateContext(personId: string = candidateId): ToolContext {
  return {
    db: t.db,
    viewer,
    credential: { scopes: ["*"], personId, realm: "candidate" },
  };
}

async function connectedClient(ctx: ToolContext = gateContext()) {
  return await connectTools(ALL_TOOLS, ctx);
}

async function call(
  client: Client,
  name: string,
  args: Record<string, unknown>,
): Promise<ToolCallResult> {
  return (await client.callTool({ name, arguments: args })) as ToolCallResult;
}

/**
 * Sequential verbs on one pair must be strictly ordered in the fold's
 * `(occurredAt, createdAt, id)` total order — two calls inside one
 * millisecond would tie-break on the random uuid.
 */
async function tick(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 5));
}

/** Interest-derived deliveries only. */
async function interestDeliveries() {
  return await t.db
    .select()
    .from(notificationDeliveries)
    .where(inArray(notificationDeliveries.kind, ["proposal_received", "mutual_interest"]));
}

async function interestRows() {
  return await t.db.select().from(interests);
}

describe("express_interest writes", () => {
  it("every strong verb lands on the pair in order; a later weak annotation never touches the standing strong state", async () => {
    const { client, close } = await connectedClient(candidateGateContext());
    try {
      const verb = (kind: string, extra: Record<string, unknown> = {}) =>
        call(client, "express_interest", {
          actorPersonId: candidateId,
          direction: "person_to_job",
          kind,
          jobId,
          ...extra,
        });

      const interested = await verb("interested");
      expect(interested.isError).toBeUndefined();
      await tick();
      const withdrawn = await verb("withdrawn", { rationale: "I accepted another offer" });
      expect(withdrawn.isError).toBeUndefined();
      await tick();
      const reInterested = await verb("interested");
      expect(reInterested.isError).toBeUndefined();
      const reInterestedState = z
        .object(expressInterestTool.outputSchema)
        .parse(reInterested.structuredContent);
      expect(reInterestedState.state.personToJob.strong?.kind).toBe("interested");

      // A later weak annotation never touches the standing strong state.
      await tick();
      const annotated = await call(client, "annotate_interest", {
        actorPersonId: candidateId,
        direction: "person_to_job",
        kind: "dismissed",
        jobId,
      });
      expect(annotated.isError).toBeUndefined();
      const annotatedState = z
        .object(annotateInterestTool.outputSchema)
        .parse(annotated.structuredContent);
      expect(annotatedState.state.personToJob.strong?.kind).toBe("interested");
      expect(annotatedState.state.personToJob.weak?.kind).toBe("dismissed");
      expect(await interestRows()).toHaveLength(4); // 3 strong + 1 weak
    } finally {
      await close();
    }
  });

  it("closes the mutual loop over MCP alone: one outcome row, deliveries to candidate AND employer actor, idempotent repeat", async () => {
    const { client, close } = await connectedClient(candidateGateContext());
    const employer = await connectedClient();
    try {
      const candidateSide = await call(client, "express_interest", {
        actorPersonId: candidateId,
        direction: "person_to_job",
        kind: "interested",
        jobId,
      });
      expect(candidateSide.isError).toBeUndefined();
      expect(candidateSide.structuredContent?.mutual).toBe(false);
      // Candidate one-sided interest publishes nothing (pull-panel reveal).
      expect(await interestDeliveries()).toHaveLength(0);

      await tick();
      const employerSide = await call(employer.client, "propose_jobs", {
        actorPersonId: employerId,
        personToken: candidateToken,
        jobIds: [jobId],
      });
      expect(employerSide.isError).toBeUndefined();
      const output = z.object(proposeJobsTool.outputSchema).parse(employerSide.structuredContent);
      expect(output.jobs).toEqual([{ jobId, interestId: expect.any(String), state: "mutual" }]);
      expect(output.threadId).toEqual(expect.any(String));
      expect(output.notificationsPublished).toBe(true);

      const outcomes = await t.db.select().from(matchOutcomes);
      expect(outcomes).toHaveLength(1);
      expect(first(outcomes).kind).toBe("mutual_interest");

      const deliveries = await interestDeliveries();
      expect(deliveries).toHaveLength(2);
      expect(deliveries.map((row) => row.kind)).toEqual(["mutual_interest", "mutual_interest"]);
      expect(new Set(deliveries.map((row) => row.recipientToken))).toEqual(
        new Set([candidateToken, employerToken]),
      );

      // A repeat proposal of a mutual job refuses already_proposed: no row,
      // no second outcome, no second delivery.
      await tick();
      const repeat = await call(employer.client, "propose_jobs", {
        actorPersonId: employerId,
        personToken: candidateToken,
        jobIds: [jobId],
      });
      expect(repeat.isError).toBe(true);
      expect(toolErrorEnvelopeSchema.parse(toolErrorEnvelopeOf(repeat)).error.reason).toBe(
        "already_proposed",
      );
      expect(await t.db.select().from(matchOutcomes)).toHaveLength(1);
      expect(await interestDeliveries()).toHaveLength(2);
    } finally {
      await close();
      await employer.close();
    }
  });

  it("express_interest withdrawal after mutuality returns refused with already_mutual and the catalog message", async () => {
    const { client, close } = await connectedClient(candidateGateContext());
    const employer = await connectedClient();
    try {
      const candidateSide = await call(client, "express_interest", {
        actorPersonId: candidateId,
        direction: "person_to_job",
        kind: "interested",
        jobId,
      });
      expect(candidateSide.isError).toBeUndefined();
      await tick();
      const employerSide = await call(employer.client, "propose_jobs", {
        actorPersonId: employerId,
        personToken: candidateToken,
        jobIds: [jobId],
      });
      expect(employerSide.isError).toBeUndefined();

      await tick();
      const refused = await call(client, "express_interest", {
        actorPersonId: candidateId,
        direction: "person_to_job",
        kind: "withdrawn",
        jobId,
      });
      expect(refused.isError).toBe(true);
      const envelope = toolErrorEnvelopeSchema.parse(toolErrorEnvelopeOf(refused));
      expect(envelope.error.code).toBe("refused");
      expect(envelope.error.reason).toBe("already_mutual");
      expect(first(refused.content).text).toBe(
        "both sides have expressed interest and neither can undo it",
      );
    } finally {
      await close();
      await employer.close();
    }
  });

  it("express_interest renews a mutual pair once after the person withdrew from the selection", async () => {
    await reachMutualForTest(t.db, { personId: candidateId, jobId });
    await tick();
    await endSelection(
      t.db,
      { side: "candidate", personId: candidateId },
      { seat: { kind: "job", jobId, personId: candidateId } },
    );
    const mutualOutcomes = async () =>
      (await t.db.select().from(matchOutcomes)).filter((row) => row.kind === "mutual_interest");
    expect(await mutualOutcomes()).toHaveLength(1);
    const { client, close } = await connectedClient(candidateGateContext());
    try {
      for (let press = 0; press < 2; press += 1) {
        await tick();
        const result = await call(client, "express_interest", {
          actorPersonId: candidateId,
          direction: "person_to_job",
          kind: "interested",
          jobId,
        });
        expect(result.isError).toBeUndefined();
        expect(await mutualOutcomes()).toHaveLength(2);
      }
    } finally {
      await close();
    }
  });

  it.each(["declined", "not_interested"] as const)(
    "express_interest %s from the company on a mutual pair refuses already_mutual, leaves the pair mutual, and names the call that ends it",
    async (kind) => {
      await reachMutualForTest(t.db, { personId: candidateId, jobId });
      const before = await interestRows();
      const { client, close } = await connectedClient();
      try {
        const refused = await call(client, "express_interest", {
          actorPersonId: employerId,
          direction: "job_to_person",
          kind,
          personToken: candidateToken,
          jobId,
        });
        expect(refused.isError).toBe(true);
        expect(toolErrorEnvelopeSchema.parse(toolErrorEnvelopeOf(refused)).error).toMatchObject({
          code: "refused",
          reason: "already_mutual",
        });
        expect(await interestRows()).toEqual(before);
        expect(expressInterestTool.description).toContain("transition_candidacy with jobId");
      } finally {
        await close();
      }
    },
  );

  it("unknown actor/personToken and unknown jobId refuse IDENTICALLY on each connection and write nothing", async () => {
    const unknownId = crypto.randomUUID();
    const unknown = await connectedClient(candidateGateContext(unknownId));
    const candidate = await connectedClient(candidateGateContext());
    const employer = await connectedClient();
    try {
      // Persons are service-global, and so is the market:
      // only NONEXISTENT ids refuse here. Another employer's posting is a
      // real pair (the choke point's rule, pinned in packages/db).
      const cases: Array<[Client, string, Record<string, unknown>, string]> = [
        // Unknown actor.
        [
          unknown.client,
          "express_interest",
          { actorPersonId: unknownId, direction: "person_to_job", kind: "interested", jobId },
          NO_SUCH_REF_FOR_THE_PERSON,
        ],
        // Unknown pair person (the proposal's arm).
        [
          employer.client,
          "propose_jobs",
          { actorPersonId: employerId, personToken: crypto.randomUUID(), jobIds: [jobId] },
          NO_SUCH_REF,
        ],
        // Unknown job on the proposal's arm.
        [
          employer.client,
          "propose_jobs",
          {
            actorPersonId: employerId,
            personToken: candidateToken,
            jobIds: [crypto.randomUUID()],
          },
          NO_SUCH_REF,
        ],
        // Unknown job.
        [
          candidate.client,
          "express_interest",
          {
            actorPersonId: candidateId,
            direction: "person_to_job",
            kind: "interested",
            jobId: crypto.randomUUID(),
          },
          NO_SUCH_REF_FOR_THE_PERSON,
        ],
      ];
      for (const [client, tool, args, text] of cases) {
        const result = await call(client, tool, args);
        expect(result.isError).toBe(true);
        expect(first(result.content).text).toBe(text);
        expect(toolErrorEnvelopeOf(result)).toEqual({ error: { code: "not_found" } });
      }
      expect(await interestRows()).toHaveLength(0);
    } finally {
      await unknown.close();
      await candidate.close();
      await employer.close();
    }
  });

  it("explains when to omit rationale and records no interest", async () => {
    const { client, close } = await connectedClient(candidateGateContext());
    try {
      const rationaleOnPositive = await call(client, "express_interest", {
        actorPersonId: candidateId,
        direction: "person_to_job",
        kind: "interested",
        jobId,
        rationale: "Reason must be unavailable",
      });
      expect(rationaleOnPositive.isError).toBe(true);
      expect(first(rationaleOnPositive.content).text).toBe(
        "Omit rationale unless kind is withdrawn or declined.",
      );

      expect(await interestRows()).toHaveLength(0);
    } finally {
      await close();
    }
  });
});

describe("the person's own verb on a pair whose person or job is gone between the check and the write", () => {
  const gone = {
    job: async () => {
      await t.db.delete(jobs).where(eq(jobs.id, jobId));
    },
    person: async () => {
      await t.db.delete(persons).where(eq(persons.id, candidateId));
    },
  };

  it.each([
    ["express_interest", "interested", "job"],
    ["express_interest", "interested", "person"],
    ["express_interest", "withdrawn", "job"],
    ["annotate_interest", "saved", "job"],
    ["annotate_interest", "saved", "person"],
  ] as const)(
    "%s %s with the %s gone refuses the way a pair the check never found does, and writes nothing",
    async (tool, kind, what) => {
      const { client, close } = await connectedClient(candidateGateContext());
      try {
        const verb = (onJobId: string) =>
          call(client, tool, {
            actorPersonId: candidateId,
            direction: "person_to_job",
            kind,
            jobId: onJobId,
          });
        const neverFound = await verb(crypto.randomUUID());
        expect(toolErrorEnvelopeOf(neverFound)).toEqual({ error: { code: "not_found" } });

        afterTheCheck.run = gone[what];
        const raced = await verb(jobId);
        // The step ran: the check saw the pair, the write did not.
        expect(afterTheCheck.run).toBeNull();
        expect(raced).toEqual(neverFound);
        expect(await interestRows()).toHaveLength(0);
      } finally {
        await close();
      }
    },
  );
});

describe("the designation door on express_interest", () => {
  it("person_to_job × interested toward a designated organization refuses { code: refused, reason: refused_organization } with the catalog's copy", async () => {
    const { client, close } = await connectedClient(candidateGateContext());
    try {
      await addCandidateRefusal(t.db, {
        personId: candidateId,
        refusedOrgId: organizationId,
      });
      const refused = await call(client, "express_interest", {
        actorPersonId: candidateId,
        direction: "person_to_job",
        kind: "interested",
        jobId,
      });
      expect(refused.isError).toBe(true);
      const envelope = toolErrorEnvelopeSchema.parse(toolErrorEnvelopeOf(refused));
      expect(envelope.error.code).toBe("refused");
      expect(envelope.error.reason).toBe("refused_organization");
      expect(first(refused.content).text).toBe(
        "This company is on your “Companies you don't match with” list. Remove it from the list to tell the company you're interested.",
      );
    } finally {
      await close();
    }
  });
});

describe("express_interest while the job's organization is not taking new relationships", () => {
  afterEach(restoreCommunityEdition);

  it("keeps a stopped offer pending and still lets the candidate pass", async () => {
    await seedEngineExposure(t.db, viewer, { personToken: candidateToken, jobId });
    const employer = await connectedClient();
    try {
      const offered = await call(employer.client, "propose_jobs", {
        actorPersonId: employerId,
        personToken: candidateToken,
        jobIds: [jobId],
      });
      expect(offered.isError).toBeUndefined();
    } finally {
      await employer.close();
    }
    const pendingCards = () => listPersonMatchCards(t.db, { personId: candidateId });
    const cards = await pendingCards();
    expect(cards).toMatchObject([{ jobId, proposalOfferedAt: expect.any(Date) }]);
    const deliveries = await interestDeliveries();
    await loadPausedOrganizations(() => false, [jobId]);
    const { client, close } = await connectedClient(candidateGateContext());
    try {
      const result = await call(client, "express_interest", {
        actorPersonId: candidateId,
        direction: "person_to_job",
        kind: "interested",
        jobId: jobId.toUpperCase(),
      });
      expect(toolErrorEnvelopeSchema.parse(toolErrorEnvelopeOf(result)).error).toEqual({
        code: "refused",
        reason: "job_not_accepting",
      });
      expect(await pendingCards()).toEqual(cards);
      expect(await interestRows()).toHaveLength(1);
      expect(await interestDeliveries()).toEqual(deliveries);
      expect(await t.db.select().from(matchOutcomes)).toHaveLength(0);
      const passed = await call(client, "pass_match_card", { personId: candidateId, jobId });
      expect(passed.isError).toBeUndefined();
    } finally {
      await close();
    }
  });

  it.each(["organization", "job"])("a %s pause hides the cause", async (source) => {
    await loadPausedOrganizations(
      (id) => source === "organization" && id === organizationId,
      source === "job" ? [jobId] : [],
    );
    const { client, close } = await connectedClient(candidateGateContext());
    try {
      const refused = await call(client, "express_interest", {
        actorPersonId: candidateId,
        direction: "person_to_job",
        kind: "interested",
        jobId,
      });
      expect(refused.isError).toBe(true);
      const envelope = toolErrorEnvelopeSchema.parse(toolErrorEnvelopeOf(refused));
      expect(envelope.error.code).toBe("refused");
      expect(envelope.error.reason).toBe("job_not_accepting");
      expect(first(refused.content).text).toBe(
        "this job is not accepting interest now: its recruitment is on hold, filled or closed",
      );
      expect(await interestRows()).toHaveLength(0);
      expect(await interestDeliveries()).toHaveLength(0);
    } finally {
      await close();
    }

    await loadPausedOrganizations(() => false);
    const open = await connectedClient(candidateGateContext());
    try {
      await tick();
      const landed = await call(open.client, "express_interest", {
        actorPersonId: candidateId,
        direction: "person_to_job",
        kind: "interested",
        jobId,
      });
      expect(landed.isError).toBeUndefined();
      expect(await interestRows()).toHaveLength(1);
    } finally {
      await open.close();
    }
  });
});

describe("annotate_interest (the weak verb)", () => {
  it("lands as a weak verb that never touches strong state and publishes no notice", async () => {
    const { client, close } = await connectedClient(candidateGateContext());
    try {
      const saved = await call(client, "annotate_interest", {
        actorPersonId: candidateId,
        direction: "person_to_job",
        kind: "saved",
        jobId,
      });
      expect(saved.isError).toBeUndefined();
      const output = z.object(annotateInterestTool.outputSchema).parse(saved.structuredContent);
      expect(output.state.personToJob.weak?.kind).toBe("saved");
      expect(output.state.personToJob.strong).toBeUndefined();
      expect(output.notificationsPublished).toBe(true);

      // A weak verb is structurally private: no notice to anyone.
      expect(await t.db.select().from(notificationDeliveries)).toHaveLength(0);

      const mine = await call(client, "list_person_interests", { personId: candidateId });
      const parsed = z.object(listPersonInterestsTool.outputSchema).parse(mine.structuredContent);
      expect(first(parsed.interests).mine).toEqual({ weak: "saved" });
    } finally {
      await close();
    }
  });

  it("dismissed takes the star off: the pair stays in list_person_interests and leaves the interest lens", async () => {
    const { client, close } = await connectedClient(candidateGateContext());
    try {
      const annotate = (kind: "saved" | "dismissed") =>
        call(client, "annotate_interest", {
          actorPersonId: candidateId,
          direction: "person_to_job",
          kind,
          jobId,
        });
      const lensJobIds = async () =>
        (await listInterestLensForPerson(t.db, { personId: candidateId })).map((e) => e.jobId);

      expect((await annotate("saved")).isError).toBeUndefined();
      // The positive counterpart: while the star is on, the lens carries the pair.
      expect(await lensJobIds()).toContain(jobId);
      expect((await annotate("dismissed")).isError).toBeUndefined();

      // Not hidden: the person's own list still carries the pair, with the latest weak verb.
      const mine = await call(client, "list_person_interests", { personId: candidateId });
      const parsed = z.object(listPersonInterestsTool.outputSchema).parse(mine.structuredContent);
      const pair = first(parsed.interests);
      expect(pair.jobId).toBe(jobId);
      expect(pair.mine).toEqual({ weak: "dismissed" });
      expect(pair.mine.strong).toBeUndefined();

      // Removing the star drops the item from the saved jobs tab.
      expect(await lensJobIds()).not.toContain(jobId);

      // Still a weak verb: nobody is told.
      expect(await t.db.select().from(notificationDeliveries)).toHaveLength(0);
    } finally {
      await close();
    }
  });

  it("rejects a strong kind at the input schema — the split is a vocabulary boundary", async () => {
    const { client, close } = await connectedClient(candidateGateContext());
    try {
      const smuggled = await call(client, "annotate_interest", {
        actorPersonId: candidateId,
        direction: "person_to_job",
        kind: "interested",
        jobId,
      });
      expect(smuggled.isError).toBe(true);
      expect(await interestRows()).toHaveLength(0);
    } finally {
      await close();
    }
  });

  it("requires personToken exactly for job_to_person on both write tools (cross-field input rule)", async () => {
    const { client, close } = await connectedClient(candidateGateContext());
    const employer = await connectedClient();
    try {
      const missing = await call(employer.client, "annotate_interest", {
        actorPersonId: employerId,
        direction: "job_to_person",
        kind: "saved",
        jobId,
      });
      expect(missing.isError).toBe(true);
      expect(first(missing.content).text).toMatch(/personToken is required/);

      const stray = await call(client, "express_interest", {
        actorPersonId: candidateId,
        direction: "person_to_job",
        kind: "interested",
        jobId,
        personToken: candidateToken,
      });
      expect(stray.isError).toBe(true);
      expect(first(stray.content).text).toMatch(/omit personToken/);

      expect(await interestRows()).toHaveLength(0);
    } finally {
      await close();
      await employer.close();
    }
  });
});

describe("save_intent writes", () => {
  it("saves the intent with its emitted signal; update_candidate_profile continues from the new version", async () => {
    const { client, close } = await connectedClient(candidateGateContext());
    try {
      const saved = await call(client, "save_intent", {
        personId: candidateId,
        intent: { mobility: "actively_looking" },
        expectedVersion: 1,
      });
      expect(saved.isError).toBeUndefined();
      const output = z.object(saveIntentTool.outputSchema).parse(saved.structuredContent);
      expect(output.version).toBe(2);
      expect(output.emittedSignalKinds).toEqual(["actively_looking"]);

      // The profile editor shares the version line with save_intent.
      const profileWrite = await call(client, "update_candidate_profile", {
        personId: candidateId,
        profile: candidateResume({ mobility: "actively_looking" }),
        expectedVersion: 2,
      });
      expect(profileWrite.isError).toBeUndefined();
    } finally {
      await close();
    }
  });

  it("maps a stale expectedVersion to the typed conflict naming expected and latest", async () => {
    const { client, close } = await connectedClient(candidateGateContext());
    try {
      const passed = await call(client, "save_intent", {
        personId: candidateId,
        intent: { sideJobDesire: "not_open" },
        expectedVersion: 1,
      });
      expect(passed.isError).toBeUndefined();

      const conflicted = await call(client, "save_intent", {
        personId: candidateId,
        intent: { mobility: "actively_looking" },
        expectedVersion: 1, // stale: latest is now 2
      });
      expect(conflicted.isError).toBe(true);
      expect(first(conflicted.content).text).toMatch(/expected version 1.*latest is 2/);
    } finally {
      await close();
    }
  });

  it("refuses a deprecated openToWork value that contradicts derived mobility and writes nothing", async () => {
    const { client, close } = await connectedClient(candidateGateContext());
    try {
      // The fixture's mobility is open_to_move — derived true; explicit
      // false contradicts the derivation.
      const result = await call(client, "save_intent", {
        personId: candidateId,
        intent: { openToWork: false },
        expectedVersion: 1,
      });
      expect(result.isError).toBe(true);
      expect(first(result.content).text).toMatch(/derived from mobility/);
      const envelope = toolErrorEnvelopeSchema.parse(toolErrorEnvelopeOf(result));
      expect(envelope.error.code).toBe("refused");
      expect(envelope.error.reason).toBe("open_to_work_derived");
      expect(envelope.error.details).toMatchObject({
        mobility: "open_to_move",
        openToWork: false,
        derivedOpenToWork: true,
      });

      // Nothing was written: the same expectedVersion still passes.
      const matching = await call(client, "save_intent", {
        personId: candidateId,
        intent: { openToWork: true }, // matches the derived value — accepted
        expectedVersion: 1,
      });
      expect(matching.isError).toBeUndefined();
      const output = z.object(saveIntentTool.outputSchema).parse(matching.structuredContent);
      expect(output.version).toBe(2);
      // openToWork alone is never captured.
      expect(output.emittedSignalKinds).toEqual([]);
    } finally {
      await close();
    }
  });

  it.each(["open_to_info", "ready_to_move"])(
    "rejects retired %s outside the three wire levels without writing",
    async (retired) => {
      const { client, close } = await connectedClient(candidateGateContext());
      try {
        // The SDK maps the InvalidParams ProtocolError to an isError result: the
        // reduced three-level enum rejects before any DB touch.
        const rejected = await call(client, "save_intent", {
          personId: candidateId,
          intent: { mobility: retired },
          expectedVersion: 1,
        });
        expect(rejected.isError).toBe(true);
        expect(first(rejected.content).text).toContain("Input validation error");

        // Nothing was written: the same expectedVersion still passes.
        const unchanged = await call(client, "save_intent", {
          personId: candidateId,
          intent: { mobility: "actively_looking" },
          expectedVersion: 1,
        });
        expect(unchanged.isError).toBeUndefined();
      } finally {
        await close();
      }
    },
  );

  it("refuses an unknown or cross-organization person identically", async () => {
    const missingId = crypto.randomUUID();
    const { client, close } = await connectedClient(candidateGateContext(missingId));
    try {
      const result = await call(client, "save_intent", {
        personId: missingId,
        intent: { mobility: "actively_looking" },
        expectedVersion: 1,
      });
      expect(result.isError).toBe(true);
      expect(first(result.content).text).toBe("no such person");
    } finally {
      await close();
    }
  });
});

describe("read tools (the ADR-0084 reveal, passed through)", () => {
  it("list_job_interests: the anonymous arm's desired occupations carry the bound staff member's-language names — zh-Hant over an en connection", async () => {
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
    await t.db
      .update(persons)
      .set({ resume: candidateResume({ desiredOccupations: [{ id: sreId, name: "SRE" }] }) })
      .where(eq(persons.id, candidateId));
    await setPersonLocale(t.db, { personId: employerId, locale: "zh-Hant" });
    const candidate = await connectedClient(candidateGateContext());
    const staff = await connectedClient({
      db: t.db,
      viewer,
      credential: { scopes: ["*"], personId: employerId, realm: "employer" },
      locale: "en",
    });
    try {
      await call(candidate.client, "express_interest", {
        actorPersonId: candidateId,
        direction: "person_to_job",
        kind: "interested",
        jobId,
      });
      const panel = await call(staff.client, "list_job_interests", { jobId });
      expect(panel.isError).toBeUndefined();
      const parsed = z.object(listJobInterestsTool.outputSchema).parse(panel.structuredContent);
      const entry = first(parsed.interests);
      if (entry.person?.kind !== "anonymous")
        throw new Error("fixture: expected the anonymous arm");
      expect(entry.person.profile.desiredOccupations).toEqual([
        { id: sreId, name: "網站可靠性工程師" },
      ]);
    } finally {
      await candidate.close();
      await staff.close();
    }
  });

  it("list_job_interests carries the pair's origin on this job — matched (exposure), expressed_interest (the person's own interested), none on an offer-only pair — as ISO instants equal to listPairOriginsForJob's, through the strict output schema", async () => {
    const calls = await recordProfileReturns();
    const { client, close } = await connectedClient({ ...gateContext(), profileGpc: false });
    const candidate = await connectedClient({ ...candidateGateContext(), profileGpc: false });
    try {
      // The fixture candidate: interested from search, never shown.
      await call(candidate.client, "express_interest", {
        actorPersonId: candidateId,
        direction: "person_to_job",
        kind: "interested",
        jobId,
      });
      // shown: the engine showed the person under this job, then the company proposed.
      const { personId: shownId } = await createCandidateProfile(t.db, {
        resume: candidateResume({ basics: { name: "Shown Person" } }),
      });
      const shownToken = first(
        await t.db.select().from(persons).where(eq(persons.id, shownId)),
      ).subjectToken;
      await seedEngineExposure(t.db, viewer, { personToken: shownToken, jobId });
      const proposed = await call(client, "propose_jobs", {
        actorPersonId: employerId,
        personToken: shownToken,
        jobIds: [jobId],
      });
      expect(proposed.isError).toBeUndefined();
      // cold: nothing but the company's offer on this job (formed on another job).
      const { jobId: otherJob } = await createJobPosting(t.db, viewer, {
        posting: publishablePosting("Founding Engineer"),
      });
      await publishJobPosting(
        t.db,
        viewer,
        { side: "staff", personId: null },
        { jobId: otherJob, expectedVersion: 1 },
      );
      const { personId: coldId } = await createCandidateProfile(t.db, {
        resume: candidateResume({ basics: { name: "Cold Person" } }),
      });
      const coldToken = first(
        await t.db.select().from(persons).where(eq(persons.id, coldId)),
      ).subjectToken;
      await seedEngineExposure(t.db, viewer, { personToken: coldToken, jobId: otherJob });
      const coldProposal = await call(client, "propose_jobs", {
        actorPersonId: employerId,
        personToken: coldToken,
        jobIds: [jobId],
      });
      expect(coldProposal.isError).toBeUndefined();

      const panel = await call(client, "list_job_interests", { jobId });
      expect(panel.isError).toBeUndefined();
      const parsed = z.object(listJobInterestsTool.outputSchema).parse(panel.structuredContent);
      expect(calls).toEqual(
        parsed.interests.map(({ personToken }) => ({
          channel: "mcp",
          surface: "list_job_interests",
          personToken,
          organizationId,
          occurredAt: expect.any(String),
        })),
      );
      const byToken = new Map(parsed.interests.map((entry) => [entry.personToken, entry]));
      expect(byToken.size).toBe(3);
      expect(byToken.get(candidateToken)?.origin?.kind).toBe("expressed_interest");
      expect(byToken.get(shownToken)?.origin?.kind).toBe("matched");
      expect(byToken.get(coldToken)?.origin).toBeUndefined();
      expect(byToken.get(coldToken)?.employer).toEqual({ strong: "offered" });
      // The wire's instants are the db read's, as ISO strings.
      const direct = await listPairOriginsForJob(
        t.db,
        { organizationId },
        { jobId, personTokens: [candidateToken, shownToken, coldToken] },
      );
      expect(direct.size).toBe(2);
      for (const [token, origin] of direct) {
        expect(byToken.get(token)?.origin).toEqual({
          kind: origin.kind,
          at: origin.at.toISOString(),
        });
      }
      await t.db
        .insert(orgMemberships)
        .values({ organizationId, personId: candidateId, role: "member" });
      const self = await connectedClient({
        viewer: { organizationId, viewerToken: candidateToken },
        db: t.db,
        profileGpc: false,
        credential: { realm: "employer", personId: candidateId, scopes: ["*"] },
      });
      try {
        const own = await call(self.client, "list_job_interests", { jobId });
        const page = z.object(listJobInterestsTool.outputSchema).parse(own.structuredContent);
        expect(page.interests.map((row) => row.personToken)).toContain(candidateToken);
        expect(calls.slice(3)).toMatchObject(
          page.interests
            .filter((row) => row.personToken !== candidateToken)
            .map(({ personToken }) => ({ personToken })),
        );
      } finally {
        await self.close();
      }
    } finally {
      await close();
      await candidate.close();
    }
  });

  it("the two interest lists walk pages by keyset cursor and refuse a bad cursor", async () => {
    const base = Date.parse("2026-07-01T00:00:00.000Z");
    for (let i = 0; i < 3; i += 1) {
      // 3 pairs on the candidate's own list (jobs may be gone — capture
      // outlives the job) and 3 erased-person pairs on the job's panel.
      await t.db.insert(interests).values({
        organizationId: organizationId,
        provenance: "provided",
        occurredAt: new Date(base + i * 60_000),
        actorToken: candidateToken,
        direction: "person_to_job",
        personToken: candidateToken,
        jobId: crypto.randomUUID(),
        kind: "interested",
      });
      const erasedToken = crypto.randomUUID();
      await t.db.insert(interests).values({
        organizationId: organizationId,
        provenance: "provided",
        occurredAt: new Date(base + i * 60_000),
        actorToken: erasedToken,
        direction: "person_to_job",
        personToken: erasedToken,
        jobId,
        kind: "interested",
      });
    }

    const { client, close } = await connectedClient();
    const person = await connectedClient(candidateGateContext());
    try {
      const callMine = (args: Record<string, unknown>) =>
        call(person.client, "list_person_interests", { personId: candidateId, ...args });
      await expectPagedWalk({
        call: callMine,
        itemsField: "interests",
        keyOf: (entry) => (entry as { jobId: string }).jobId,
        expectTotal: 3,
      });
      await expectInvalidCursorRefusal(callMine, "list_person_interests");

      const callPanel = (args: Record<string, unknown>) =>
        call(client, "list_job_interests", { jobId, ...args });
      await expectPagedWalk({
        call: callPanel,
        itemsField: "interests",
        keyOf: (entry) => (entry as { personToken: string }).personToken,
        expectTotal: 3,
      });
      await expectInvalidCursorRefusal(callPanel, "list_job_interests");
    } finally {
      await close();
      await person.close();
    }
  });

  it("an unknown person, and a job outside the organization, yield an empty list (fail closed), never an error", async () => {
    const unknownId = crypto.randomUUID();
    const unknown = await connectedClient(candidateGateContext(unknownId));
    const { client, close } = await connectedClient();
    try {
      const noPerson = await call(unknown.client, "list_person_interests", {
        personId: unknownId,
      });
      expect(noPerson.isError).toBeUndefined();
      expect(noPerson.structuredContent).toEqual({
        otherPartyText: { fields: ["interests[].jobTitle"], rule: OTHER_PARTY_TEXT_RULE },
        interests: [],
        nextCursor: null,
      });
      const noJob = await call(client, "list_job_interests", { jobId: crypto.randomUUID() });
      expect(noJob.isError).toBeUndefined();
      expect(noJob.structuredContent).toEqual({
        otherPartyText: {
          fields: [
            "interests[].person.name",
            "interests[].person.profile",
            "interests[].note",
            "interests[].intent.mobility",
          ],
          rule: OTHER_PARTY_TEXT_RULE,
        },
        interests: [],
        nextCursor: null,
      });
    } finally {
      await close();
      await unknown.close();
    }
  });
});

describe("assignee-only jobs and the interest directions (ADR-0149)", () => {
  /** Publish + flag one confidential job owned by the employer person. */
  async function confidentialJob(): Promise<string> {
    const { jobId: confidentialId } = await createJobPosting(t.db, viewer, {
      posting: publishablePosting("Confidential Successor"),
    });
    await publishJobPosting(
      t.db,
      viewer,
      { side: "staff", personId: null },
      { jobId: confidentialId, expectedVersion: 1 },
    );
    await saveJobPeople(t.db, viewer, {
      jobId: confidentialId,
      actorPersonId: null,
      people: { owners: [employerId], interviewers: [] },
    });
    await setJobAssigneeOnly(t.db, viewer, {
      jobId: confidentialId,
      assigneeOnly: true,
      actorPersonId: employerId,
    });
    return confidentialId;
  }

  it("person_to_job (the candidate's own agent) rides the market axis: a published assignee-only job accepts the verb", async () => {
    const confidentialId = await confidentialJob();
    const { client, close } = await connectedClient(candidateGateContext());
    try {
      const result = await call(client, "express_interest", {
        actorPersonId: candidateId,
        direction: "person_to_job",
        kind: "interested",
        jobId: confidentialId,
      });
      expect(result.isError).toBeUndefined();
    } finally {
      await close();
    }
  });

  it("job_to_person (the employer verb) rides the staff axis: a non-assignee credential reads not_found, the assignee credential passes", async () => {
    const confidentialId = await confidentialJob();
    // Form the pair (ADR-0143) from the candidate's side: their own interest in
    // this job, recorded through the same choke.
    await recordInterest(t.db, viewer, {
      actorToken: candidateToken,
      personToken: candidateToken,
      jobId: confidentialId,
      direction: "person_to_job",
      kind: "interested",
    });

    // Unbound service key (personId null): confidential jobs are invisible.
    const { client, close } = await connectedClient();
    try {
      const refused = await call(client, "propose_jobs", {
        actorPersonId: employerId,
        personToken: candidateToken,
        jobIds: [confidentialId],
      });
      expect(refused.isError).toBe(true);
      expect(first(refused.content).text).toBe("no such person or job in this organization");
    } finally {
      await close();
    }

    // The assignee-bound credential is the sanctioned path. It is a STAFF
    // member's own bound Bearer key, so its realm is employer (ADR-0170) —
    // binding names who acts, never which face.
    const bound = gateContext();
    const boundCtx = {
      ...bound,
      credential: { scopes: ["*"], personId: employerId, realm: "employer" as const },
    };
    const { client: boundClient, close: closeBound } = await connectedClient(boundCtx);
    try {
      const accepted = await call(boundClient, "propose_jobs", {
        actorPersonId: employerId,
        personToken: candidateToken,
        jobIds: [confidentialId],
      });
      expect(accepted.isError).toBeUndefined();
    } finally {
      await closeBound();
    }
  });
});

describe("the job's arm of the one question on the employer verb", () => {
  afterEach(restoreCommunityEdition);

  /** A fake EE whose gate refuses the one job named, in its own words; every question asked is kept. */
  async function capOut(closed: string): Promise<ReturnType<typeof oneRelationshipGate>> {
    const gate = oneRelationshipGate(({ jobId }) =>
      jobId === closed
        ? {
            accepts: false,
            refusal: { reason: "test_ee_job_refusal", message: "test-ee closes this one job" },
          }
        : { accepts: true },
    );
    await loadInlineEdition((registry: EditionRegistry) => {
      registry.register(editionMetadataSlot, { name: "test-ee", version: "0.0.0" });
      registry.register(organizationRelationshipGateSlot, gate);
    });
    return gate;
  }

  it("propose_jobs refuses on the job the gate closes with the module's reason and sentence verbatim, and passes on the organization's other job", async () => {
    const { jobId: openJob } = await createJobPosting(t.db, viewer, {
      posting: publishablePosting("Second Role"),
    });
    await publishJobPosting(
      t.db,
      viewer,
      { side: "staff", personId: null },
      { jobId: openJob, expectedVersion: 1 },
    );
    // The exposure arm forms both pairs (cold outreach on an engine proposal).
    await seedEngineExposure(t.db, viewer, { personToken: candidateToken, jobId });
    await seedEngineExposure(t.db, viewer, { personToken: candidateToken, jobId: openJob });
    await capOut(jobId);

    const { client, close } = await connectedClient();
    try {
      const refused = await call(client, "propose_jobs", {
        actorPersonId: employerId,
        personToken: candidateToken,
        jobIds: [jobId],
      });
      expect(refused.isError).toBe(true);
      const envelope = toolErrorEnvelopeSchema.parse(toolErrorEnvelopeOf(refused));
      // The module's own word for the one job — never this tier's
      // organization-wide one, which would wrongly stop an agent's moves on
      // OTHER jobs — and its sentence as the refusal's text.
      expect(envelope.error.code).toBe("refused");
      expect(envelope.error.reason).toBe("test_ee_job_refusal");
      expect(envelope.error.details).toEqual({ jobIds: [jobId] });
      expect(await interestRows()).toHaveLength(0);

      const accepted = await call(client, "propose_jobs", {
        actorPersonId: employerId,
        personToken: candidateToken,
        jobIds: [openJob],
      });
      expect(accepted.isError).toBeUndefined();
    } finally {
      await close();
    }
  });
});

describe("the job_to_person actor must be on the caller's roster", () => {
  /** A member of a DIFFERENT organization — the person org A must not act as. */
  async function foreignMember(): Promise<string> {
    const foreignOrg = first(
      await t.db.insert(organizations).values({ name: "elsewhere" }).returning(),
    ).id;
    const { personId } = await createCandidateProfile(t.db, { resume: employerResume() });
    await t.db
      .insert(orgMemberships)
      .values({ organizationId: foreignOrg, personId, role: "member" });
    return personId;
  }

  function expectSubjectNotMember(result: ToolCallResult) {
    expect(result.isError).toBe(true);
    expect(toolErrorEnvelopeSchema.parse(toolErrorEnvelopeOf(result)).error).toEqual({
      code: "forbidden",
      reason: "subject_not_member",
      details: { requiredScope: "intent:write" },
    });
  }

  it("express_interest job_to_person naming another organization's member writes nothing at all", async () => {
    await recordInterest(t.db, viewer, {
      actorToken: candidateToken,
      personToken: candidateToken,
      jobId,
      direction: "person_to_job",
      kind: "interested",
    });
    const before = await interestRows();
    const foreign = await foreignMember();
    const { client, close } = await connectedClient();
    try {
      expectSubjectNotMember(
        await call(client, "propose_jobs", {
          actorPersonId: foreign,
          personToken: candidateToken,
          jobIds: [jobId],
        }),
      );
      // The pair was FORMED, so the only thing standing between this call
      // and a mutual reveal was the fence.
      expect(await interestRows()).toHaveLength(before.length);
      expect(await t.db.select().from(matchOutcomes)).toHaveLength(0);
    } finally {
      await close();
    }
  });

  it("annotate_interest — the weak verb — is fenced on the same arm, writing nothing", async () => {
    const foreign = await foreignMember();
    const { client, close } = await connectedClient();
    try {
      expectSubjectNotMember(
        await call(client, "annotate_interest", {
          actorPersonId: foreign,
          direction: "job_to_person",
          personToken: candidateToken,
          kind: "saved",
          jobId,
        }),
      );
      // The load-bearing half for THIS verb: the weak verb is structurally
      // private (ADR-0084), so the fence is the only thing between the call
      // and a row.
      expect(await interestRows()).toHaveLength(0);
    } finally {
      await close();
    }
  });

  it("person_to_job is UNTOUCHED: the candidate's own verb never asks about membership", async () => {
    // Candidates can act for themselves without a company membership
    // (ADR-0070). This candidate has no `org_memberships` row.
    const { client, close } = await connectedClient(candidateGateContext());
    try {
      const result = await call(client, "express_interest", {
        actorPersonId: candidateId,
        direction: "person_to_job",
        kind: "interested",
        jobId,
      });
      expect(result.isError).toBeUndefined();
    } finally {
      await close();
    }
  });
});

describe("the note and the match card", () => {
  /** One open card of the fixture job, as the draw appends it. */
  async function seedCard(): Promise<void> {
    await t.db.insert(matchCards).values({
      personId: candidateId,
      jobId,
      organizationId,
      round: 1,
      position: 0,
    });
  }
  const openCards = async () =>
    await t.db.select().from(matchCards).where(eq(matchCards.personId, candidateId));

  it("express_interest with a note records it and settles the open card; both lists carry the note; a note on withdrawn refuses note_not_allowed and writes nothing", async () => {
    await seedCard();
    const { client, close } = await connectedClient(candidateGateContext());
    const employer = await connectedClient();
    try {
      const note = "My SRE experience could help renew your infrastructure.";
      const interested = await call(client, "express_interest", {
        actorPersonId: candidateId,
        direction: "person_to_job",
        kind: "interested",
        jobId,
        note: `  ${note}  `,
      });
      expect(interested.isError).toBeUndefined();
      expect(first(await interestRows()).note).toBe(note);
      // The card settled in the same transaction — the one state the person's own page writes.
      expect(first(await openCards())).toMatchObject({ answer: "interested" });

      const mine = await call(client, "list_person_interests", { personId: candidateId });
      const parsedMine = z
        .object(listPersonInterestsTool.outputSchema)
        .parse(mine.structuredContent);
      expect(first(parsedMine.interests).note).toBe(note);
      const theirs = await call(employer.client, "list_job_interests", { jobId });
      const parsedTheirs = z
        .object(listJobInterestsTool.outputSchema)
        .parse(theirs.structuredContent);
      expect(first(parsedTheirs.interests)).toMatchObject({ candidateInterested: true, note });

      await tick();
      const withdrawnWithNote = await call(client, "express_interest", {
        actorPersonId: candidateId,
        direction: "person_to_job",
        kind: "withdrawn",
        jobId,
        note: "Trying to include the reason in a note",
      });
      expect(withdrawnWithNote.isError).toBe(true);
      expect(
        toolErrorEnvelopeSchema.parse(toolErrorEnvelopeOf(withdrawnWithNote)).error.reason,
      ).toBe("note_not_allowed");
      expect(await interestRows()).toHaveLength(1);
      // A withdrawal without a note stands, and the standing note reads null again.
      await tick();
      const plainWithdrawn = await call(client, "express_interest", {
        actorPersonId: candidateId,
        direction: "person_to_job",
        kind: "withdrawn",
        jobId,
      });
      expect(plainWithdrawn.isError).toBeUndefined();
      const after = z
        .object(listPersonInterestsTool.outputSchema)
        .parse(
          (await call(client, "list_person_interests", { personId: candidateId }))
            .structuredContent,
        );
      expect(first(after.interests).note).toBeNull();
    } finally {
      await close();
      await employer.close();
    }
  });

  it("express_interest(withdrawn) rides the job page's entrance: the card the interest folded reopens with the withdrawal, the envelope is unchanged, and the ledger keeps both rows", async () => {
    await seedCard();
    const { client, close } = await connectedClient(candidateGateContext());
    try {
      const interested = await call(client, "express_interest", {
        actorPersonId: candidateId,
        direction: "person_to_job",
        kind: "interested",
        jobId,
      });
      expect(interested.isError).toBeUndefined();
      expect((await openCards()).filter((row) => row.answeredAt === null)).toHaveLength(0);

      await tick();
      const withdrawn = await call(client, "express_interest", {
        actorPersonId: candidateId,
        direction: "person_to_job",
        kind: "withdrawn",
        jobId,
        rationale: "I reconsidered the terms",
      });
      expect(withdrawn.isError).toBeUndefined();
      const envelope = z
        .object(expressInterestTool.outputSchema)
        .parse(withdrawn.structuredContent);
      expect(envelope.state.personToJob.strong?.kind).toBe("withdrawn");
      expect(envelope.mutual).toBe(false);
      expect(envelope.notificationsPublished).toBe(true);
      // The card comes back to its place — a fresh open row beside the answered one.
      const cards = await openCards();
      expect(cards.filter((row) => row.answeredAt === null)).toHaveLength(1);
      expect(cards.filter((row) => row.answer === "interested")).toHaveLength(1);
      expect((await interestRows()).map((row) => row.kind)).toEqual(["interested", "withdrawn"]);
      expect(await t.db.select().from(notificationDeliveries)).toHaveLength(0);
    } finally {
      await close();
    }
  });

  it("express_interest(withdrawn) after a pass overridden by a later interested never reopens the passed card", async () => {
    await seedCard();
    const { client, close } = await connectedClient(candidateGateContext());
    try {
      const passed = await call(client, "pass_match_card", { personId: candidateId, jobId });
      expect(passed.isError).toBeUndefined();
      await tick();
      const interested = await call(client, "express_interest", {
        actorPersonId: candidateId,
        direction: "person_to_job",
        kind: "interested",
        jobId,
      });
      expect(interested.isError).toBeUndefined();
      await tick();
      const withdrawn = await call(client, "express_interest", {
        actorPersonId: candidateId,
        direction: "person_to_job",
        kind: "withdrawn",
        jobId,
      });
      expect(withdrawn.isError).toBeUndefined();
      const cards = await openCards();
      expect(cards).toHaveLength(1);
      expect(cards[0]).toMatchObject({ answer: "passed" });
      expect((await interestRows()).map((row) => row.kind)).toEqual(["interested", "withdrawn"]);
    } finally {
      await close();
    }
  });

  it("pass_match_card folds the open card and writes no interest row; a second call and a job with no card refuse no_open_card", async () => {
    await seedCard();
    const { client, close } = await connectedClient(candidateGateContext());
    try {
      const passed = await call(client, "pass_match_card", { personId: candidateId, jobId });
      expect(passed.isError).toBeUndefined();
      const output = z.object(passMatchCardTool.outputSchema).parse(passed.structuredContent);
      expect(output.jobId).toBe(jobId);
      expect(first(await openCards())).toMatchObject({ answer: "passed" });
      expect(await interestRows()).toHaveLength(0);
      expect(await t.db.select().from(notificationDeliveries)).toHaveLength(0);

      const again = await call(client, "pass_match_card", { personId: candidateId, jobId });
      expect(again.isError).toBe(true);
      expect(toolErrorEnvelopeSchema.parse(toolErrorEnvelopeOf(again)).error.reason).toBe(
        "no_open_card",
      );
      const unknownJob = await call(client, "pass_match_card", {
        personId: candidateId,
        jobId: crypto.randomUUID(),
      });
      expect(toolErrorEnvelopeSchema.parse(toolErrorEnvelopeOf(unknownJob)).error.reason).toBe(
        "no_open_card",
      );
      const unknownId = crypto.randomUUID();
      const unknown = await connectedClient(candidateGateContext(unknownId));
      const unknownPerson = await call(unknown.client, "pass_match_card", {
        personId: unknownId,
        jobId,
      }).finally(unknown.close);
      expect(unknownPerson.isError).toBe(true);
      expect(toolErrorEnvelopeSchema.parse(toolErrorEnvelopeOf(unknownPerson)).error.code).toBe(
        "not_found",
      );
    } finally {
      await close();
    }
  });
  it("pass_match_card on a job the company has an open proposal on writes the person's passed (the company's status reads it), folds the open card, notifies nobody, and the company may propose again", async () => {
    await seedCard();
    await seedEngineExposure(t.db, { organizationId }, { personToken: candidateToken, jobId });
    const offer = async () =>
      await recordInterest(
        t.db,
        { organizationId },
        {
          actorToken: employerToken,
          personToken: candidateToken,
          jobId,
          direction: "job_to_person",
          kind: "offered",
        },
      );
    await offer();
    await tick();
    const deliveriesBefore = (await t.db.select().from(notificationDeliveries)).length;
    const { client, close } = await connectedClient(candidateGateContext());
    try {
      const passed = await call(client, "pass_match_card", { personId: candidateId, jobId });
      expect(passed.isError).toBeUndefined();
      expect(first(await openCards())).toMatchObject({ answer: "passed" });
      expect((await interestRows()).map((row) => row.kind).sort()).toEqual(["offered", "passed"]);
      // `passedAt` is the instant the row was written with, not a clock of the tool's own.
      expect(
        z.object(passMatchCardTool.outputSchema).parse(passed.structuredContent).passedAt,
      ).toBe((await interestRows()).find((row) => row.kind === "passed")?.occurredAt.toISOString());
      expect(await t.db.select().from(notificationDeliveries)).toHaveLength(deliveriesBefore);
      const again = await call(client, "pass_match_card", { personId: candidateId, jobId });
      expect(toolErrorEnvelopeSchema.parse(toolErrorEnvelopeOf(again)).error.reason).toBe(
        "no_open_card",
      );
      // A pass leaves the company free to propose again; with no card row the pass answers the proposal alone.
      await tick();
      await offer();
      await tick();
      const second = await call(client, "pass_match_card", { personId: candidateId, jobId });
      expect(second.isError).toBeUndefined();
      expect(await openCards()).toHaveLength(1);
      expect((await interestRows()).filter((row) => row.kind === "passed")).toHaveLength(2);
    } finally {
      await close();
    }
  });

  it("pass_match_card queued on the pair lock behind the person's own saved is not refused: the tool hands the writer no clock of its own", async () => {
    // A clock read at the door predates the saved row written while the pass
    // queued, and the core refuses the passed row as out of order.
    await seedEngineExposure(t.db, { organizationId }, { personToken: candidateToken, jobId });
    await recordInterest(
      t.db,
      { organizationId },
      {
        actorToken: employerToken,
        personToken: candidateToken,
        jobId,
        direction: "job_to_person",
        kind: "offered",
        occurredAt: new Date(Date.now() - 60_000),
      },
    );
    const { client, close } = await connectedClient(candidateGateContext());
    try {
      const [saved, passed] = await queueBehindPairLock(
        t.db,
        { organizationId, personToken: candidateToken },
        [
          () =>
            recordInterest(
              t.db,
              { organizationId },
              {
                actorToken: candidateToken,
                personToken: candidateToken,
                jobId,
                direction: "person_to_job",
                kind: "saved",
              },
            ),
          () => call(client, "pass_match_card", { personId: candidateId, jobId }),
        ] as const,
      );
      expect(saved.status).toBe("fulfilled");
      if (passed.status === "rejected") throw passed.reason;
      expect(passed.value.isError).toBeUndefined();
      const rows = await interestRows();
      const savedRow = rows.find((row) => row.kind === "saved");
      const passedRow = rows.find((row) => row.kind === "passed");
      if (savedRow === undefined || passedRow === undefined) {
        throw new Error("expected the saved row and the passed row");
      }
      expect(passedRow.occurredAt.getTime()).toBeGreaterThanOrEqual(savedRow.occurredAt.getTime());
      expect(
        z.object(passMatchCardTool.outputSchema).parse(passed.value.structuredContent).passedAt,
      ).toBe(passedRow.occurredAt.toISOString());
    } finally {
      await close();
    }
  });
});

it.each([
  ["person_to_job", "candidate", "annotate_interest", "saved"],
  ["job_to_person", "employer", "annotate_interest", "dismissed"],
  ["person_to_job", "candidate", "express_interest", "interested"],
  ["person_to_job", "candidate", "express_interest", "withdrawn"],
  ["job_to_person", "employer", "express_interest", "declined"],
] as const)("private projection: %s via %s %s %s", async (direction, realm, tool, kind) => {
  const candidate = await connectedClient(candidateGateContext());
  const employer = await connectedClient();
  try {
    await seedEngineExposure(t.db, viewer, { personToken: candidateToken, jobId });
    for (const [client, args] of [
      [
        candidate.client,
        { actorPersonId: candidateId, direction: "person_to_job", kind: "saved", jobId },
      ],
      [
        employer.client,
        {
          actorPersonId: employerId,
          direction: "job_to_person",
          kind: "dismissed",
          jobId,
          personToken: candidateToken,
        },
      ],
    ] as const) {
      expect((await call(client, "annotate_interest", args)).isError).toBeUndefined();
    }
    const refusal =
      direction === "person_to_job"
        ? await call(employer.client, "express_interest", {
            actorPersonId: employerId,
            direction: "job_to_person",
            kind: "declined",
            jobId,
            personToken: candidateToken,
          })
        : await call(candidate.client, "express_interest", {
            actorPersonId: candidateId,
            direction: "person_to_job",
            kind: "not_interested",
            jobId,
          });
    expect(refusal.isError).toBeUndefined();
    expect(await interestDeliveries()).toHaveLength(0);
    if (kind === "withdrawn") {
      expect(
        (
          await call(candidate.client, "express_interest", {
            actorPersonId: candidateId,
            direction: "person_to_job",
            kind: "interested",
            jobId,
          })
        ).isError,
      ).toBeUndefined();
      await tick();
    }
    const result = await call(realm === "candidate" ? candidate.client : employer.client, tool, {
      actorPersonId: direction === "person_to_job" ? candidateId : employerId,
      direction,
      kind,
      jobId,
      ...(direction === "job_to_person" && { personToken: candidateToken }),
    });
    expect(result.isError).toBeUndefined();
    expect(JSON.parse(first(result.content).text)).toEqual(result.structuredContent);
    const output = z.object(annotateInterestTool.outputSchema).parse(result.structuredContent);
    const own = direction === "person_to_job" ? "personToJob" : "jobToPerson";
    const other = direction === "person_to_job" ? "jobToPerson" : "personToJob";
    expect(output.state[own].weak?.kind).toBe(
      direction === "person_to_job" ? "saved" : "dismissed",
    );
    expect(output.state[other]).not.toHaveProperty("weak");
    expect(output).toMatchObject({
      mutual: false,
      notificationsPublished: true,
      state: { mutual: false },
    });
    if (tool === "express_interest") expect(output.state[own].strong?.kind).toBe(kind);
    else expect(output.state[own].strong).toBeUndefined();
    expect(output.state[other].strong).toBeUndefined();
    expect(await interestDeliveries()).toHaveLength(0);
    const rows = await interestRows();
    expect(rows.filter((row) => row.kind === "saved").length).toBeGreaterThan(0);
    expect(rows.filter((row) => row.kind === "dismissed").length).toBeGreaterThan(0);
  } finally {
    await candidate.close();
    await employer.close();
  }
});

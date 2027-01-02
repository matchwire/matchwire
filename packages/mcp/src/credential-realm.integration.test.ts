import { randomUUID } from "node:crypto";
import {
  addCandidateRefusal,
  candidateRefusals,
  closeDb,
  createCandidateProfile,
  createJobPosting,
  impressions,
  interests,
  jobs,
  notificationDeliveries,
  organizations,
  orgMemberships,
  persons,
  publishNotification,
  recordInterest,
} from "@matchwire/db";
import { createTestDb, first, type TestDb, truncateAll } from "@matchwire/db/testing";
import { reindexJob, reindexPerson } from "@matchwire/rag";
import { precomputeAllForTest } from "@matchwire/rag/testing";
import {
  CANDIDATE_PROFILE_VERSION,
  type CandidateProfile,
  JOB_POSTING_VERSION,
  type JobPosting,
  NOTIFICATION_EVENT_VERSION,
  type NotificationEvent,
} from "@matchwire/schema";
import { Client, ProtocolErrorCode } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { ResolvedViewer } from "./auth";
import { listEmployerThreadsTool } from "./employer-thread-tools";
import { annotateInterestTool, expressInterestTool } from "./interest-tools";
import { createMcpServer } from "./server";
import { matchTool, productTools, searchTool } from "./tools";
import { toolErrorEnvelopeOf } from "./tool-error";

/**
 * The realm boundary at the MCP surface (ADR-0170), through the PRODUCTION
 * composition root (`createMcpServer` with `getDb()` repointed at the harness
 * database — the market-transparency precedent).
 *
 * The whole suite turns on ONE person who is BOTH a company's staff member and
 * a job-seeker with a profile — the case that breaks a binding-based realm
 * guess. Two credentials are built for that single person, identical in every
 * field EXCEPT `realm`:
 *
 * - the employer-realm one is the person-bound Bearer key `org-connections.tsx`
 *   mints for a hiring team,
 * - the candidate-realm one is the OAuth token the ADR-0098 consent flow mints.
 */

let t: TestDb;
let previousUrl: string | undefined;
let organizationId: string;
let rivalOrganizationId: string;
/** The dual-role person: this organization's staff member AND a job-seeker. */
let staffPersonId: string;
let staffToken: string;
/** An unrelated job-seeker, so the organization's streams are never singletons. */
let otherPersonId: string;
let otherToken: string;

const resume = (name: string): CandidateProfile => ({
  schemaVersion: CANDIDATE_PROFILE_VERSION,
  basics: { name },
  desiredLocations: ["JP-13"],
  publications: [{ name: "Introduction to distributed systems", provenance: "provided" }],
  currentSalary: { currency: "JPY", amount: 5_500_000, provenance: "provided" },
});

const posting = (title: string): JobPosting => ({
  schemaVersion: JOB_POSTING_VERSION,
  title,
  description: "Help build the AI-native talent marketplace.",
  hiringOrganization: { name: "matchwire" },
  jobLocation: "JP-13",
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
  const [own, rival] = (
    await t.db
      .insert(organizations)
      .values([{ name: "Hiring Organization One" }, { name: "Competing Organization" }])
      .returning()
  ).map((row) => row.id);
  if (own === undefined || rival === undefined) throw new Error("seed failed");
  organizationId = own;
  rivalOrganizationId = rival;
  ({ personId: staffPersonId } = await createCandidateProfile(t.db, {
    resume: resume("Taro Joint"),
  }));
  // A member of the hiring organization: the employer credential bound to
  // this person passes the seat check.
  await t.db
    .insert(orgMemberships)
    .values({ organizationId, personId: staffPersonId, role: "member" });
  ({ personId: otherPersonId } = await createCandidateProfile(t.db, {
    resume: resume("Hana Different"),
  }));
  staffToken = first(
    await t.db.select().from(persons).where(eq(persons.id, staffPersonId)),
  ).subjectToken;
  otherToken = first(
    await t.db.select().from(persons).where(eq(persons.id, otherPersonId)),
  ).subjectToken;
});

/**
 * The two credentials under test. Same organization, same bound persona, same
 * scopes — `realm` is the ONLY difference, which is exactly the point.
 */
function boundEmployer(scopes: string[] = ["*"]): ResolvedViewer {
  return {
    viewer: { organizationId, viewerToken: staffToken },
    scopes,
    personId: staffPersonId,
    realm: "employer",
  };
}

/** The organization's own key, bound to nobody. */
function unboundEmployer(scopes: string[] = ["*"]): ResolvedViewer {
  return {
    viewer: { organizationId, viewerToken: randomUUID() },
    scopes,
    personId: null,
    realm: "employer",
  };
}

function candidate(scopes: string[] = ["*"]): ResolvedViewer {
  return {
    viewer: { organizationId, viewerToken: staffToken },
    scopes,
    personId: staffPersonId,
    realm: "candidate",
  };
}

async function connectedClient(resolved: ResolvedViewer) {
  const server = createMcpServer(resolved);
  const client = new Client({ name: "test-client", version: "0.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return {
    client,
    async close() {
      await client.close();
      await server.close();
    },
  };
}

interface ToolCallResult {
  isError?: boolean;
  content: { type: string; text: string }[];
  structuredContent?: Record<string, unknown>;
}

/** One tool call on a fresh connection for `resolved`. */
async function call(
  resolved: ResolvedViewer,
  name: string,
  args: Record<string, unknown> = {},
): Promise<ToolCallResult> {
  const { client, close } = await connectedClient(resolved);
  try {
    return (await client.callTool({ name, arguments: args })) as ToolCallResult;
  } finally {
    await close();
  }
}

/** Seed a published posting owned by `ownerId`, stamped directly (db-int posture). */
async function seedPublished(ownerId: string, title: string): Promise<string> {
  const created = await createJobPosting(
    t.db,
    { organizationId: ownerId },
    { posting: posting(title) },
  );
  await t.db.update(jobs).set({ publishedAt: new Date() }).where(eq(jobs.id, created.jobId));
  return created.jobId;
}

describe("a person-bound employer key is an employer at every realm fork", () => {
  it("the person's own agent lists their pairs with every employer", async () => {
    const ownJob = await seedPublished(organizationId, "Our job");
    const rivalJob = await seedPublished(rivalOrganizationId, "Competing job");
    await recordInterest(
      t.db,
      { organizationId },
      {
        actorToken: staffToken,
        personToken: staffToken,
        jobId: ownJob,
        direction: "person_to_job",
        kind: "interested",
      },
    );
    await recordInterest(
      t.db,
      { organizationId: rivalOrganizationId },
      {
        actorToken: staffToken,
        personToken: staffToken,
        jobId: rivalJob,
        direction: "person_to_job",
        kind: "interested",
      },
    );

    const asCandidate = await call(candidate(), "list_person_interests", {
      personId: staffPersonId,
    });
    expect((asCandidate.structuredContent as { interests: unknown[] }).interests).toHaveLength(2);
  });

  it("drops the personal delivery pin and narrows by organization instead — two different axes over the same rows", async () => {
    // Four rows across two organizations and two recipients, so neither arm's
    // answer is a subset of the other's: each sees exactly its own axis.
    await seedDelivery(staffToken, organizationId);
    await seedDelivery(otherToken, organizationId);
    await seedDelivery(otherToken, rivalOrganizationId);
    await seedDelivery(staffToken, rivalOrganizationId);

    const asEmployer = await call(boundEmployer(), "list_notification_deliveries");
    expect(asEmployer.isError).not.toBe(true);
    expect((asEmployer.structuredContent as { deliveries: unknown[] }).deliveries).toHaveLength(2);

    // The candidate face keeps its personal pin, unchanged — and is NOT
    // narrowed by the organization anchor: its own mail from the rival
    // employer is still its own mail.
    const asCandidate = await call(candidate(), "list_notification_deliveries");
    expect((asCandidate.structuredContent as { deliveries: unknown[] }).deliveries).toHaveLength(2);
  });

  it("is greeted with the employer first voice on connect", async () => {
    const employer = await connectedClient(boundEmployer());
    try {
      expect(employer.client.getInstructions()).toContain("list_job_pipelines");
    } finally {
      await employer.close();
    }
    const jobSeeker = await connectedClient(candidate());
    try {
      expect(jobSeeker.client.getInstructions()).toContain("list_selections");
    } finally {
      await jobSeeker.close();
    }
  });
});

/** Publish one non-gated delivery addressed to `recipientToken`. */
async function seedDelivery(recipientToken: string, sourceOrganizationId: string): Promise<void> {
  const event: NotificationEvent = {
    schemaVersion: NOTIFICATION_EVENT_VERSION,
    addressedTo: "candidate",
    kind: "profile_view",
    organizationId: sourceOrganizationId,
    recipientToken,
    subject: { kind: "organization", ref: sourceOrganizationId },
    occurredAt: new Date(),
  };
  const result = await publishNotification(t.db, event);
  expect(result.status).toBe("published");
}

/**
 * ARM GUARD — the three tools whose FACE is chosen by an input field instead
 * of by the tool. Each serves both faces, so the tool itself stays reachable
 * from both realms and each ARM is closed to the other realm.
 *
 * What is refused is an INPUT: the name resolves for either realm, the tool is
 * listed for either realm, and no branch here reads stored data — so the
 * refusal can never answer a question about rows the caller cannot see. The
 * separation of NAMES stays the registration loop's job alone.
 *
 * Every credential below carries `["*"]`, so no assertion can be satisfied by
 * a scope that happens to be missing: `realm` is the only moving part.
 */
describe("tools whose face is an input field serve each arm to its own realm alone", () => {
  const REALM_REFUSAL = { code: "forbidden", reason: "realm_arm_mismatch" };
  let jobId: string;

  beforeEach(async () => {
    jobId = await seedPublished(organizationId, "Guarded job");
  });

  /**
   * Both arms of each tool as thunks — the seeds they name are rebuilt per
   * test, so the arguments cannot be materialized at collection time.
   */
  const CASES = [
    {
      tool: expressInterestTool.name,
      employerArm: () => ({
        actorPersonId: staffPersonId,
        direction: "job_to_person",
        jobId,
        personToken: otherToken,
        kind: "declined",
      }),
      candidateArm: () => ({
        actorPersonId: staffPersonId,
        direction: "person_to_job",
        jobId,
        kind: "interested",
      }),
    },
    {
      tool: annotateInterestTool.name,
      employerArm: () => ({
        actorPersonId: staffPersonId,
        direction: "job_to_person",
        jobId,
        personToken: otherToken,
        kind: "saved",
      }),
      candidateArm: () => ({
        actorPersonId: staffPersonId,
        direction: "person_to_job",
        jobId,
        kind: "saved",
      }),
    },
    {
      tool: matchTool.name,
      employerArm: () => ({ jobId }),
      candidateArm: () => ({ personId: staffPersonId }),
    },
  ];

  it.each(CASES)(
    "a candidate realm is refused the employer arm of $tool",
    async ({ tool, employerArm }) => {
      const result = await call(candidate(), tool, employerArm());
      expect(result.isError).toBe(true);
      expect(toolErrorEnvelopeOf(result)?.error).toEqual(REALM_REFUSAL);
    },
  );

  it.each(CASES)(
    "a candidate realm keeps the candidate arm of $tool",
    async ({ tool, candidateArm }) => {
      const result = await call(candidate(), tool, candidateArm());
      expect(toolErrorEnvelopeOf(result)?.error).not.toEqual(REALM_REFUSAL);
    },
  );

  // The staff member names themself, the only person a bound connection may
  // name; the organization's unbound key names the same person.
  it.each(
    CASES.flatMap(({ tool, candidateArm }) =>
      (
        [
          ["bound to a person", boundEmployer],
          ["unbound", unboundEmployer],
        ] as const
      ).map(([binding, employer]) => ({ tool, candidateArm, binding, employer })),
    ),
  )(
    "an employer realm $binding is refused the candidate arm of $tool, and nothing is written",
    async ({ tool, candidateArm, employer }) => {
      const result = await call(employer(), tool, candidateArm());
      expect(result.isError).toBe(true);
      expect(toolErrorEnvelopeOf(result)?.error).toEqual(REALM_REFUSAL);
      expect(await t.db.select().from(interests)).toHaveLength(0);
      expect(await t.db.select().from(impressions)).toHaveLength(0);
      expect(await t.db.select().from(notificationDeliveries)).toHaveLength(0);
    },
  );

  it.each([expressInterestTool.name, annotateInterestTool.name])(
    "the refused candidate arm of %s reads no record: an existing job and an unknown one answer alike",
    async (tool) => {
      const candidateArm = (
        CASES.find((row) => row.tool === tool) as (typeof CASES)[number]
      ).candidateArm();
      for (const employer of [boundEmployer, unboundEmployer]) {
        const existing = await call(employer(), tool, candidateArm);
        const unknown = await call(employer(), tool, { ...candidateArm, jobId: randomUUID() });
        expect(toolErrorEnvelopeOf(existing)?.error).toEqual(REALM_REFUSAL);
        expect(unknown).toEqual(existing);
      }
    },
  );

  it.each(CASES)(
    "an employer realm keeps the employer arm of $tool",
    async ({ tool, employerArm }) => {
      const result = await call(boundEmployer(), tool, employerArm());
      expect(toolErrorEnvelopeOf(result)?.error).not.toEqual(REALM_REFUSAL);
    },
  );

  describe("search has one arm on both realms", () => {
    const REALMS = [
      ["candidate", candidate],
      ["employer", boundEmployer],
    ] as const;

    it.each(REALMS)(
      "a %s realm asking for person chunks is refused by input validation, not by the realm guard",
      async (_realm, resolved) => {
        const result = await call(resolved(), searchTool.name, {
          query: "Arm guard",
          source: "resume",
        });
        expect(result.isError).toBe(true);
        expect(result.content[0]?.text).toContain("Input validation error");
        expect(toolErrorEnvelopeOf(result)?.error).not.toEqual(REALM_REFUSAL);
      },
    );

    it.each(REALMS)(
      "a %s realm omitting the kind is not refused (the job chunks are the default)",
      async (_realm, resolved) => {
        const omitted = await call(resolved(), searchTool.name, { query: "Arm guard" });
        expect(toolErrorEnvelopeOf(omitted)?.error).not.toEqual(REALM_REFUSAL);
        expect(omitted.content[0]?.text ?? "").not.toContain("Input validation error");
        const named = await call(resolved(), searchTool.name, {
          query: "Arm guard",
          source: "job",
        });
        expect(toolErrorEnvelopeOf(named)?.error).not.toEqual(REALM_REFUSAL);
        expect(named.content[0]?.text ?? "").not.toContain("Input validation error");
      },
    );
  });

  it("the refused employer arm of express_interest writes no interest row", async () => {
    const args = {
      actorPersonId: staffPersonId,
      direction: "job_to_person",
      jobId,
      personToken: otherToken,
      kind: "declined",
    };
    const refused = await call(candidate(), expressInterestTool.name, args);
    expect(toolErrorEnvelopeOf(refused)?.error).toEqual(REALM_REFUSAL);
    expect(await t.db.select().from(interests)).toHaveLength(0);
    // The SAME arguments from the employer realm get past the arm guard and
    // reach the handler instead — the credential is the only difference.
    const allowed = await call(boundEmployer(), expressInterestTool.name, args);
    expect(toolErrorEnvelopeOf(allowed)?.error).not.toEqual(REALM_REFUSAL);
  });
});

/**
 * The cross-realm reach, closed (ADR-0171).
 *
 * The registration loop was once realm-blind, so a candidate credential was
 * offered — and could call — employer-subject tools whose only guard was a
 * scope the candidate consent screen grants. The realm filter on that loop
 * closed it, and the describe below reads the closure over every declared
 * tool, listed and called. The two tests here fix the credential and the
 * tool that the closure is read against.
 *
 * No cache reset precedes a listing: the memo is keyed by realm, so a
 * listing taken here can only ever be this realm's.
 *
 * The tool is referenced through the registry (`listEmployerThreadsTool.name`)
 * rather than a string literal, so a misspelled name cannot read as the hole.
 */
describe("cross-realm reach into employer-subject tools (ADR-0170/0171, closed)", () => {
  const EMPLOYER_TOOL = listEmployerThreadsTool.name;

  /**
   * The first fixes the CREDENTIAL: a candidate credential reaches a
   * legitimately candidate-subject tool, so the seed and wiring are sound.
   */
  it("a candidate credential does reach its own candidate-subject tools", async () => {
    const result = await call(candidate(["profile:read"]), "get_candidate_profile", {
      personId: staffPersonId,
    });
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toMatchObject({ personId: staffPersonId });
  });

  /**
   * The second fixes the TOOL: an employer realm is offered it and can call
   * it, so it catches a rename, an edition skip, or a registry removal.
   */
  it("an employer realm is offered the employer-subject tool and can call it", async () => {
    const { client, close } = await connectedClient(boundEmployer(["thread:read"]));
    try {
      const names = (await client.listTools()).tools.map((tool) => tool.name);
      expect(names).toContain(EMPLOYER_TOOL);
      const result = (await client.callTool({
        name: EMPLOYER_TOOL,
        arguments: {},
      })) as ToolCallResult;
      expect(result.isError).not.toBe(true);
    } finally {
      await close();
    }
  });
});

/**
 * The bar the registration skip has to clear (ADR-0131, now on the realm
 * axis): in the wrong realm a tool must be indistinguishable from a name that
 * never existed — no listing, no dedicated error, no database work. This is
 * also why no second guard sits at call time: a refusal there would answer in
 * different words and give the name away.
 */
describe("in the wrong realm a tool is indistinguishable from a name that never existed", () => {
  /** Name-scrubbed outcome, so only the SHAPE of the answer is compared. */
  async function outcomeOf(client: Client, name: string): Promise<Record<string, unknown>> {
    try {
      const result = await client.callTool({ name, arguments: {} });
      return {
        kind: "result",
        result: JSON.parse(JSON.stringify(result).replaceAll(name, "<name>")) as unknown,
      };
    } catch (error) {
      const protocolError = error as { code?: unknown; message?: unknown };
      return {
        kind: "error",
        code: protocolError.code,
        message: String(protocolError.message).replaceAll(name, "<name>"),
      };
    }
  }

  /** Every tool name this realm is offered. */
  async function listedNames(resolved: ResolvedViewer): Promise<string[]> {
    const { client, close } = await connectedClient(resolved);
    try {
      return (await client.listTools()).tools.map((tool) => tool.name);
    } finally {
      await close();
    }
  }

  // A read and a write, so the equivalence is not an artifact of one shape.
  it.each(["list_employer_threads", "create_job_posting"])(
    "a candidate realm calling %s gets the never-existed answer, with the name as the only difference",
    async (employerTool) => {
      const { client, close } = await connectedClient(candidate());
      try {
        const gated = await outcomeOf(client, employerTool);
        const neverExisted = await outcomeOf(client, "tool_that_never_existed");
        expect(gated).toEqual(neverExisted);
        // A JSON-RPC error, not a tool result: the specification's answer.
        expect(gated).toMatchObject({ kind: "error", code: ProtocolErrorCode.InvalidParams });
      } finally {
        await close();
      }
    },
  );

  it("an employer connection cannot remove even its own staff member's candidate exclusion", async () => {
    const entry = await addCandidateRefusal(t.db, {
      personId: staffPersonId,
      refusedOrgId: rivalOrganizationId,
    });
    const before = await t.db.select().from(candidateRefusals);
    const { client, close } = await connectedClient(boundEmployer());
    try {
      await expect(
        client.callTool({ name: "remove_refusal", arguments: { refusalId: entry.id } }),
      ).rejects.toMatchObject({ code: ProtocolErrorCode.InvalidParams });
      expect(await t.db.select().from(candidateRefusals)).toEqual(before);
    } finally {
      await close();
    }
  });

  // An employer who could inspect a person's shelf could discover unshared materials.
  it.each([
    "list_materials",
    "register_material",
    "retry_material_import",
    // Disclosure state is the same shape one layer in: an employer face that
    // could read it would learn which OTHER organizations the person opened
    // to, from the very credential the gate exists to bound.
    "list_material_disclosures",
    "list_material_disclosure_events",
    // The suggestion pair is the same shape: the read would be an existence
    // oracle over another person's nudges, and the write answers for them.
    "list_candidate_suggestions",
    "dismiss_suggestion",
    // The frame card's set-aside exit is the same shape: the write answers
    // for a named person, and an employer face over it could quiet an axis
    // the person never asked to quiet.
    "dismiss_frame_consultation",
    // The person's own activity report: an employer face over it
    // would read a named person's whole search history rollup — every
    // employer's movement included — from the very credential the realm gate
    // exists to bound.
    "get_candidate_report",
    // The settings matrix is the same shape once more: an employer face over
    // it would answer which channels a named person left on — from the very
    // credential the realm gate exists to bound.
    "get_notification_preferences",
    "set_notification_preference",
    "get_drafting_instructions",
    "set_drafting_instruction",
    "get_reply_draft_setting",
    "set_reply_draft_setting",
    "get_interest_note_draft",
    "get_published_job_posting",
    // The person's own pairs, chats and selection records, read and answered
    // as the person: the company reads and moves its side of them with tools
    // of its own.
    "list_person_interests",
    "list_conversations",
    "get_conversation",
    "reply_to_conversation",
    "list_selections",
    "get_selection",
    "withdraw_from_selection",
    "respond_interview_slot",
    "record_interview_intent",
    // The market ranked for a person: an employer face over it would read the
    // jobs of every other company as one person is recommended them.
    "recommend_jobs",
    // A person's own document and the frame of their saved conditions: an
    // employer meets candidates only on the lists of people who surfaced in
    // its organization (canon §6), never by naming a person — and an unbound
    // key, which no persona check holds, is the credential that could.
    "get_candidate_profile",
    "count_jobs_in_frame",
    "list_jobs_in_frame",
  ])(
    "an employer realm calling %s gets the never-existed answer, with the name as the only difference",
    async (candidateTool) => {
      for (const employer of [boundEmployer(), unboundEmployer()]) {
        const { client, close } = await connectedClient(employer);
        try {
          const gated = await outcomeOf(client, candidateTool);
          const neverExisted = await outcomeOf(client, "tool_that_never_existed");
          expect(gated, employer.personId === null ? "unbound key" : "bound key").toEqual(
            neverExisted,
          );
          expect(gated).toMatchObject({ kind: "error", code: ProtocolErrorCode.InvalidParams });
        } finally {
          await close();
        }
      }
    },
  );

  it("and writes nothing on the way, because no handler is reached at all", async () => {
    // VALID arguments on purpose. An input-invalid call would leave the table
    // empty whether or not the tool was registered, so it would prove nothing
    // about the gate; these arguments DO create a row for a realm that is
    // offered the tool, which the control below pins.
    const args = { posting: posting("Out-of-scope job") };
    const asCandidate = await connectedClient(candidate());
    try {
      expect(await t.db.select().from(jobs)).toHaveLength(0);
      await expect(
        asCandidate.client.callTool({ name: "create_job_posting", arguments: args }),
      ).rejects.toMatchObject({ code: ProtocolErrorCode.InvalidParams });
      expect(await t.db.select().from(jobs)).toHaveLength(0);
    } finally {
      await asCandidate.close();
    }

    const asEmployer = await connectedClient(boundEmployer());
    try {
      const created = (await asEmployer.client.callTool({
        name: "create_job_posting",
        arguments: args,
      })) as ToolCallResult;
      expect(created.isError).not.toBe(true);
      expect(await t.db.select().from(jobs)).toHaveLength(1);
    } finally {
      await asEmployer.close();
    }
  });

  it("neither face is offered the other's declared tools, and neither loses its own", async () => {
    // This lane is community-pinned: no bundle adds to either face.
    const core = productTools;
    const employerOnly = core
      .filter((entry) => entry.realm === "employer")
      .map((entry) => entry.name);
    const candidateOnly = core
      .filter((entry) => entry.realm === "candidate")
      .map((entry) => entry.name);
    const candidateFacing = core
      .filter((entry) => entry.realm !== "employer")
      .map((entry) => entry.name);
    const employerFacing = core
      .filter((entry) => entry.realm !== "candidate")
      .map((entry) => entry.name);
    expect(employerOnly.length).toBeGreaterThan(0);
    expect(candidateOnly.length).toBeGreaterThan(0);

    const asCandidate = await listedNames(candidate());
    const asEmployer = await listedNames(boundEmployer());

    expect(employerOnly.filter((name) => asCandidate.includes(name))).toEqual([]);
    expect(employerOnly.filter((name) => !asEmployer.includes(name))).toEqual([]);
    // Check the reverse direction too. An employer-only registry check cannot detect a
    // candidate tool leaking across.
    expect(candidateOnly.filter((name) => asEmployer.includes(name))).toEqual([]);
    // Neither face loses what it legitimately owns.
    expect(candidateFacing.filter((name) => !asCandidate.includes(name))).toEqual([]);
    expect(employerFacing.filter((name) => !asEmployer.includes(name))).toEqual([]);
  });
});

describe("the person direction of match serves the person alone (ADR-0171, ADR-0200)", () => {
  /** Shared verbatim text so the person↔job pair ranks (dense + BM25 evidence). */
  const MATCHED_TEXT = "Builds resilient distributed services.";

  /** Deterministic unit vector on a text-derived axis (identical text → aligned). */
  function embeddingFor(text: string): number[] {
    let hash = 0;
    for (const char of text) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
    const vector = new Array<number>(1536).fill(0);
    vector[hash % 1536] = 1;
    return vector;
  }
  const fakeEmbedder = {
    embed: async (texts: string[]): Promise<number[][]> => texts.map(embeddingFor),
  };

  /** Basics AND intent fields present — what a raw self read carries and a projection drops. */
  const intentResume = (): CandidateProfile => ({
    schemaVersion: CANDIDATE_PROFILE_VERSION,
    basics: { name: "Hana Disclosure", summary: MATCHED_TEXT },
    skills: [{ name: "TypeScript", provenance: "provided" }],
    // Work experience satisfies the readiness check.
    work: [{ name: "Acme", position: "Engineer", provenance: "provided" }],
    mobility: "actively_looking",
    openToWork: true,
    // The eligibility seam gates on desired locations too.
    desiredLocations: ["JP-13"],
  });

  /** Seed a warmed, rankable person↔job pair; returns the person. */
  async function seedWarmedPair() {
    const { personId } = await createCandidateProfile(t.db, { resume: intentResume() });
    await reindexPerson(t.db, { personId }, fakeEmbedder);
    const { jobId: matchedJobId } = await createJobPosting(
      t.db,
      { organizationId },
      {
        posting: {
          schemaVersion: JOB_POSTING_VERSION,
          title: "Distributed Systems Engineer",
          description: MATCHED_TEXT,
          hiringOrganization: { name: "matchwire" },
          jobLocation: "JP-13",
          skills: ["TypeScript"],
        },
      },
    );
    await t.db.update(jobs).set({ publishedAt: new Date() }).where(eq(jobs.id, matchedJobId));
    await reindexJob(t.db, { organizationId, jobId: matchedJobId }, fakeEmbedder);
    await precomputeAllForTest(t.db);
    const token = first(
      await t.db.select().from(persons).where(eq(persons.id, personId)),
    ).subjectToken;
    return { personId, token };
  }

  /** The person's own OAuth credential — resolution carries NO organization. */
  function selfCredential(personId: string, token: string): ResolvedViewer {
    return {
      viewer: { viewerToken: token },
      scopes: ["search:read"],
      personId,
      realm: "candidate",
    };
  }

  it("the person's own credential reads their raw document (self read, ADR-0117)", async () => {
    const { personId, token } = await seedWarmedPair();
    const result = await call(selfCredential(personId, token), "match", { personId });
    expect(result.isError).not.toBe(true);
    const { proposals } = result.structuredContent as {
      proposals: Array<{ candidate: Record<string, unknown> }>;
    };
    expect(proposals.length).toBeGreaterThan(0);
    for (const proposal of proposals) {
      expect(proposal.candidate.mobility).toBe("actively_looking");
      expect(proposal.candidate.openToWork).toBe(true);
      expect((proposal.candidate.basics as { name: string }).name).toBe("Hana Disclosure");
    }
  });
});

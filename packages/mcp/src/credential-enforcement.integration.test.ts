import {
  createCandidateProfile,
  createJobPosting,
  evaluationRequests,
  materialRequests,
  organizations,
  orgMemberships,
  persons,
  publishJobPosting,
} from "@matchwire/db";
import { createTestDb, surfaceForTest, type TestDb, truncateAll } from "@matchwire/db/testing";
import {
  CANDIDATE_PROFILE_VERSION,
  type CandidateProfile,
  type ViewerContext,
} from "@matchwire/schema";
import type { Client } from "@modelcontextprotocol/client";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { resolveViewerContext } from "./auth";
import {
  connectTools,
  publishablePosting,
  type ToolCallResult,
} from "./testing/confidential-job-world";
import type { ToolContext, ToolCredential } from "./tool";
import { toolErrorEnvelopeOf } from "./tool-error";
import { productTools } from "./tools";

/**
 * With a real database, the single `registerProductTool` choke point refuses
 * in the order
 * scope → binding → handler, with the `forbidden` envelope, before any
 * handler or gate involvement. The registry-wide declaration sweep is
 * `tool-scope.test.ts`; these are the live deny/allow paths on
 * representative tools. stdio and HTTP both serve THIS registry through
 * `createMcpServer` (`server.ts`/`stdio.ts`), so the enforcement proven here
 * is transport-independent by construction.
 */

let t: TestDb;
let organizationId: string;
let viewer: ViewerContext;
let candidateId: string;
let otherPersonId: string;
let jobId: string;

const resume = (name: string): CandidateProfile => ({
  schemaVersion: CANDIDATE_PROFILE_VERSION,
  basics: { name },
});

beforeAll(async () => {
  t = await createTestDb();
});

afterAll(async () => {
  await t.drop();
});

beforeEach(async () => {
  await truncateAll(t.db);
  const org = (
    await t.db.execute(`INSERT INTO organizations (name) VALUES ('enforcement') RETURNING id`)
  ).rows[0] as { id: string };
  organizationId = org.id;
  viewer = { organizationId, viewerToken: crypto.randomUUID() };
  ({ personId: candidateId } = await createCandidateProfile(t.db, {
    resume: resume("Hana Bound"),
  }));
  ({ personId: otherPersonId } = await createCandidateProfile(t.db, {
    resume: resume("Taro Other"),
  }));
  ({ jobId } = await createJobPosting(t.db, viewer, {
    posting: publishablePosting("Founding Engineer"),
  }));
  await publishJobPosting(
    t.db,
    viewer,
    { side: "staff", personId: null },
    { jobId, expectedVersion: 1 },
  );
  // The organization met the candidate on its job, so a request may name them.
  await surfaceForTest(t.db, { organizationId, personId: candidateId, jobId });
});

async function connectedClient(credential: ToolCredential) {
  const ctx: ToolContext = {
    db: t.db,
    viewer,
    credential,
  };
  return await connectTools(productTools, ctx);
}

async function call(
  client: Client,
  name: string,
  args: Record<string, unknown>,
): Promise<ToolCallResult> {
  return (await client.callTool({ name, arguments: args })) as ToolCallResult;
}

function expectForbidden(result: ToolCallResult, reason: string, requiredScope?: string) {
  expect(result.isError).toBe(true);
  expect(toolErrorEnvelopeOf(result)).toEqual({
    error: { code: "forbidden", reason, ...(requiredScope && { details: { requiredScope } }) },
  });
}

describe("the caller's identity comes from a stored credential alone", () => {
  const AUDIENCES = ["candidate", "employer", "both"] as const;
  const realEnv = process.env;
  afterEach(() => {
    process.env = realEnv;
  });

  /** Every `MW_` variable the deployment left unset answers with a person's id. */
  function answerEveryUnsetVariable() {
    process.env = new Proxy(realEnv, {
      get: (env, name) =>
        Reflect.get(env, name) ??
        (typeof name === "string" && name.startsWith("MW_") ? candidateId : undefined),
      has: (env, name) =>
        Reflect.has(env, name) || (typeof name === "string" && name.startsWith("MW_")),
    });
  }

  // Goes in the pull request that supersedes this clause of ADR-0073.
  it("no variable of the deployment answers for an empty or an unknown secret", async () => {
    answerEveryUnsetVariable();
    expect(process.env.MW_PROBE_OF_THIS_TEST).toBe(candidateId);
    for (const secret of ["", "a-secret-that-names-no-credential"]) {
      for (const audience of AUDIENCES) {
        expect(
          await resolveViewerContext(t.db, secret, audience),
          "an identity taken from the environment is retired (ADR-0073): a secret that names no stored credential resolves to nobody",
        ).toBeNull();
      }
    }
  });
});

describe("scope enforcement", () => {
  it("a call whose required scope is missing is refused with the forbidden envelope, handler unreached", async () => {
    const { client, close } = await connectedClient({
      scopes: ["intent:read"],
      personId: null,
      realm: "employer",
    });
    try {
      // posting:read is not granted — the published posting must NOT leak.
      const result = await call(client, "list_job_postings", {});
      expectForbidden(result, "insufficient_scope", "posting:read");
      expect(result.content[0]?.text).toContain("list_job_postings forbidden");
    } finally {
      await close();
    }
  });

  it("the granted scope passes; deny-all {} refuses everything", async () => {
    const scoped = await connectedClient({
      scopes: ["posting:read"],
      personId: null,
      realm: "employer",
    });
    try {
      const ok = await call(scoped.client, "list_job_postings", {});
      expect(ok.isError).toBeUndefined();
    } finally {
      await scoped.close();
    }
    const denyAll = await connectedClient({ scopes: [], personId: null, realm: "employer" });
    try {
      expectForbidden(
        await call(denyAll.client, "list_job_postings", {}),
        "insufficient_scope",
        "posting:read",
      );
    } finally {
      await denyAll.close();
    }
  });

  it("a forbidden write on a job axis never reaches the published-job check or the handler", async () => {
    const { client, close } = await connectedClient({
      scopes: ["posting:read"],
      personId: null,
      realm: "employer",
    });
    try {
      const result = await call(client, "transition_candidacy", {
        candidacyId: crypto.randomUUID(),
        to: "declined",
      });
      expectForbidden(result, "insufficient_scope", "pipeline:write");
    } finally {
      await close();
    }
  });
});

describe("persona binding enforcement", () => {
  it("binding: required — an unbound explicit-scope credential is refused (supervisor-blind MCP equivalent)", async () => {
    const { client, close } = await connectedClient({
      scopes: ["application:read"],
      personId: null,
      realm: "employer",
    });
    try {
      const result = await call(client, "list_selections", { personId: candidateId });
      expectForbidden(result, "binding_required", "application:read");
    } finally {
      await close();
    }
  });

  it("binding: required — an unbound sole-element wildcard is refused the same way", async () => {
    const { client, close } = await connectedClient({
      scopes: ["*"],
      personId: null,
      realm: "employer",
    });
    try {
      const result = await call(client, "list_selections", { personId: candidateId });
      expectForbidden(result, "binding_required", "application:read");
    } finally {
      await close();
    }
  });

  it("a bound credential passes as its own person and is refused as anyone else (pure comparison)", async () => {
    const { client, close } = await connectedClient({
      scopes: ["application:read"],
      personId: candidateId,
      realm: "candidate",
    });
    try {
      const own = await call(client, "list_selections", { personId: candidateId });
      expect(own.isError).toBeUndefined();

      const other = await call(client, "list_selections", { personId: otherPersonId });
      expectForbidden(other, "persona_mismatch");
    } finally {
      await close();
    }
  });

  it("bound persona is held on ifBound tools too, and match is subject-checked ONLY in the personId direction", async () => {
    const { client, close } = await connectedClient({
      scopes: ["search:read"],
      personId: candidateId,
      realm: "candidate",
    });
    try {
      // personId direction, another person: refused before any matching.
      const mismatch = await call(client, "match", { personId: otherPersonId });
      expectForbidden(mismatch, "persona_mismatch");

      // jobId direction: no subject in the input, so the persona check never
      // runs. This credential is turned away one axis over — by the arm guard,
      // whose envelope carries no requiredScope because scope is not the axis.
      const jobDirection = await call(client, "match", { jobId });
      expect(jobDirection.isError).toBe(true);
      expect(toolErrorEnvelopeOf(jobDirection)?.error).toEqual({
        code: "forbidden",
        reason: "realm_arm_mismatch",
      });
    } finally {
      await close();
    }
  });

  it("the jobId direction stays unchecked for an employer realm bound to a person", async () => {
    // The other half of the claim above: with the arm guard satisfied, a bound
    // credential still sails through the subject-less direction — binding and
    // realm are orthogonal, and neither stands in for the other. The person is
    // on the roster: an employer credential bound to anybody else is stopped
    // by the seat check before any direction is read.
    await t.db
      .insert(orgMemberships)
      .values({ organizationId, personId: candidateId, role: "member" });
    const { client, close } = await connectedClient({
      scopes: ["search:read"],
      personId: candidateId,
      realm: "employer",
    });
    try {
      const jobDirection = await call(client, "match", { jobId });
      expect(jobDirection.isError).toBeFalsy();
    } finally {
      await close();
    }
  });

  it("an employer credential bound to a person hears persona_mismatch, not the arm's refusal, when it names another on the candidate arm", async () => {
    await t.db
      .insert(orgMemberships)
      .values({ organizationId, personId: candidateId, role: "member" });
    const { client, close } = await connectedClient({
      scopes: ["search:read", "intent:write"],
      personId: candidateId,
      realm: "employer",
    });
    try {
      const saved = { direction: "person_to_job", jobId, kind: "saved" };
      const interested = { ...saved, kind: "interested" };
      for (const [tool, naming] of [
        ["match", (personId: string) => ({ personId })],
        ["annotate_interest", (id: string) => ({ ...saved, actorPersonId: id })],
        ["express_interest", (id: string) => ({ ...interested, actorPersonId: id })],
      ] as const) {
        const other = await call(client, tool, naming(otherPersonId));
        expectForbidden(other, "persona_mismatch");
      }
    } finally {
      await close();
    }
  });

  it("a candidate connection that leaves its person out reads its own profile and its own matches", async () => {
    const { client, close } = await connectedClient({
      scopes: ["profile:read", "search:read"],
      personId: candidateId,
      realm: "candidate",
    });
    try {
      const profile = await call(client, "get_candidate_profile", {});
      expect(profile.isError).toBeUndefined();
      expect(profile.structuredContent).toMatchObject({
        personId: candidateId,
        profile: { basics: { name: "Hana Bound" } },
      });
      // `match` with neither id is the person's own arm on this face.
      const own = await call(client, "match", {});
      expect(own.isError).toBeUndefined();
      expect(own.structuredContent).toHaveProperty("proposals");
    } finally {
      await close();
    }
  });

  it("a staff connection that passes match neither id keeps the input error, and is not made the candidate arm", async () => {
    await t.db
      .insert(orgMemberships)
      .values({ organizationId, personId: candidateId, role: "member" });
    const { client, close } = await connectedClient({
      scopes: ["search:read"],
      personId: candidateId,
      realm: "employer",
    });
    try {
      const neither = await call(client, "match", {});
      expect(neither.isError).toBe(true);
      expect(toolErrorEnvelopeOf(neither)).toBeUndefined();
      expect(neither.content[0]?.text).toMatch(/personId/);
      expect(neither.content[0]?.text).toMatch(/jobId/);
    } finally {
      await close();
    }
  });

  it("enforcement order is scope BEFORE binding: a wrong-scope call on a binding tool reports insufficient_scope", async () => {
    const { client, close } = await connectedClient({
      scopes: ["posting:read"],
      personId: null,
      realm: "employer",
    });
    try {
      const result = await call(client, "list_selections", { personId: candidateId });
      expectForbidden(result, "insufficient_scope", "application:read");
    } finally {
      await close();
    }
  });
});

/**
 * With `ifBoundElseMember`, an unbound service key can act only for
 * someone on its own organization's roster (ADR-0105).
 */
describe("subject org membership enforcement", () => {
  /** A person with an `org_memberships` row in `organizationId`, or in `organization`. */
  async function seedMember(name: string, organization: string = organizationId) {
    const [person] = await t.db
      .insert(persons)
      .values({
        name,
        // biome-ignore lint/suspicious/noExplicitAny: test fixture resume.
        resume: { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name } } as any,
      })
      .returning();
    const personId = (person as { id: string }).id;
    await t.db
      .insert(orgMemberships)
      .values({ organizationId: organization, personId, role: "member" });
    return personId;
  }

  async function seedOtherOrganization() {
    const [org] = await t.db.insert(organizations).values({ name: "elsewhere" }).returning();
    return (org as { id: string }).id;
  }

  /** The one shape of a well-formed `request_evaluation` call, actor varied. */
  const filing = (requesterPersonId: string, evaluatorPersonId: string) => ({
    jobId,
    requesterPersonId,
    evaluatorPersonId,
    personIds: [candidateId],
  });

  it("an unbound key naming ANOTHER organization's member as the actor is refused, and writes nothing", async () => {
    const evaluator = await seedMember("Reviewing Person");
    const foreign = await seedMember("Outside Employee", await seedOtherOrganization());
    const { client, close } = await connectedClient({
      scopes: ["evaluation:write"],
      personId: null,
      realm: "employer",
    });
    try {
      const result = await call(client, "request_evaluation", filing(foreign, evaluator));
      expectForbidden(result, "subject_not_member", "evaluation:write");
      expect(await t.db.select().from(evaluationRequests)).toHaveLength(0);
    } finally {
      await close();
    }
  });

  it("the SAME call with the caller's own member passes — the fence is not over-closed", async () => {
    const requester = await seedMember("Requesting Person");
    const evaluator = await seedMember("Reviewing Person");
    const { client, close } = await connectedClient({
      scopes: ["evaluation:write"],
      personId: null,
      realm: "employer",
    });
    try {
      const result = await call(client, "request_evaluation", filing(requester, evaluator));
      expect(result.isError).toBeFalsy();
      expect(await t.db.select().from(evaluationRequests)).toHaveLength(1);
    } finally {
      await close();
    }
  });

  it("nonexistent, other-organization, and organization-less subjects refuse IDENTICALLY (no existence oracle)", async () => {
    const evaluator = await seedMember("Reviewing Person");
    const foreign = await seedMember("Outside Employee", await seedOtherOrganization());
    const { client, close } = await connectedClient({
      scopes: ["evaluation:write"],
      personId: null,
      realm: "employer",
    });
    try {
      // `candidateId` is a real person who is a member of NO organization —
      // the third input class, and the reason the single `getOrgMembership`
      // null is what makes the refusal oracle-free rather than a promise made
      // in prose.
      const envelopes: unknown[] = [];
      const texts: string[] = [];
      for (const subject of [crypto.randomUUID(), foreign, candidateId]) {
        const result = await call(client, "request_evaluation", filing(subject, evaluator));
        expectForbidden(result, "subject_not_member", "evaluation:write");
        envelopes.push(result.content.at(-1));
        texts.push(result.content[0]?.text ?? "");
      }
      expect(new Set(envelopes.map((envelope) => JSON.stringify(envelope))).size).toBe(1);
      expect(new Set(texts).size).toBe(1);
      expect(await t.db.select().from(evaluationRequests)).toHaveLength(0);
    } finally {
      await close();
    }
  });

  it("a BOUND credential is unchanged: itself passes, anyone else is persona_mismatch (not subject_not_member)", async () => {
    const requester = await seedMember("Requesting Person");
    const evaluator = await seedMember("Reviewing Person");
    const { client, close } = await connectedClient({
      scopes: ["evaluation:write"],
      personId: requester,
      realm: "employer",
    });
    try {
      const own = await call(client, "request_evaluation", filing(requester, evaluator));
      expect(own.isError).toBeFalsy();
      // Order is bound-check FIRST: a bound credential naming someone else
      // never reaches the roster question, so the operator is told the true
      // cause (their credential's persona) and not a roster fact.
      const other = await call(client, "request_evaluation", filing(evaluator, evaluator));
      expectForbidden(other, "persona_mismatch");
    } finally {
      await close();
    }
  });

  it("a bound credential is asked about its OWN person on the roster, after the persona check", async () => {
    // A bound credential cannot use the identity of another member on the same roster.
    const evaluator = await seedMember("Reviewing Person");
    const unaffiliated = await seedMember("No Membership", await seedOtherOrganization());
    const { client, close } = await connectedClient({
      scopes: ["evaluation:read"],
      personId: unaffiliated,
      realm: "employer",
    });
    try {
      expectForbidden(
        await call(client, "list_evaluation_requests", {
          direction: "sent",
          personId: unaffiliated,
        }),
        "subject_not_member",
        "evaluation:read",
      );
      // …and naming somebody else is still the persona check's to answer first.
      expectForbidden(
        await call(client, "list_evaluation_requests", { direction: "sent", personId: evaluator }),
        "persona_mismatch",
      );
    } finally {
      await close();
    }
  });

  it("a staff connection and an evaluator's connection that leave their person out act for the bound person", async () => {
    const staff = await seedMember("Hiring Person");
    const evaluator = await seedMember("Reviewing Person");
    await t.db
      .update(orgMemberships)
      .set({ role: "evaluator" })
      .where(eq(orgMemberships.personId, evaluator));
    const asStaff = await connectedClient({
      scopes: ["intent:read", "evaluation:write"],
      personId: staff,
      realm: "employer",
    });
    try {
      // No `actorPersonId`: the set is read as the bound staff member's.
      const matched = await call(asStaff.client, "list_matched_candidates", { jobId });
      expect(matched.isError).toBeUndefined();
      expect(matched.structuredContent).toHaveProperty("candidates");
      // No `requesterPersonId`: the request is filed in the bound staff member's name.
      const { requesterPersonId: _left, ...unnamed } = filing(staff, evaluator);
      const filed = await call(asStaff.client, "request_evaluation", unnamed);
      expect(filed.isError).toBeUndefined();
      expect(await t.db.select().from(evaluationRequests)).toMatchObject([
        { requesterPersonId: staff, evaluatorPersonId: evaluator },
      ]);
    } finally {
      await asStaff.close();
    }
    const asEvaluator = await connectedClient({
      scopes: ["evaluation:read"],
      personId: evaluator,
      realm: "employer",
    });
    try {
      // No `personId`: the first read of an evaluator's connection.
      const requests = await call(asEvaluator.client, "list_evaluation_requests", {
        direction: "received",
      });
      expect(requests.isError).toBeUndefined();
      // The one request addressed to the bound evaluator, so the read was theirs.
      expect(requests.structuredContent?.requests).toHaveLength(1);
    } finally {
      await asEvaluator.close();
    }
  });

  it("a foreign member is refused at the fence before the relationship gate — nothing written", async () => {
    // `request_material` would refuse `not_found` for
    // this made-up thread anchor. Getting `subject_not_member` instead is the
    // proof that the fence runs AHEAD of the gate (ADR-0105's order), not
    // merely that some refusal happened.
    const foreign = await seedMember("Outside Employee", await seedOtherOrganization());
    const { client, close } = await connectedClient({
      scopes: ["material:write"],
      personId: null,
      realm: "employer",
    });
    try {
      const result = await call(client, "request_material", {
        requesterPersonId: foreign,
        threadId: crypto.randomUUID(),
        kind: "resume",
      });
      expectForbidden(result, "subject_not_member", "material:write");
      expect(await t.db.select().from(materialRequests)).toHaveLength(0);
    } finally {
      await close();
    }
  });

  it("the sole-element wildcard gets no carve-out here either", async () => {
    // The wildcard grants every scope and puts nobody on the roster.
    const foreign = await seedMember("Outside Employee", await seedOtherOrganization());
    const evaluator = await seedMember("Reviewing Person");
    const { client, close } = await connectedClient({
      scopes: ["*"],
      personId: null,
      realm: "employer",
    });
    try {
      expectForbidden(
        await call(client, "request_evaluation", filing(foreign, evaluator)),
        "subject_not_member",
        "evaluation:write",
      );
    } finally {
      await close();
    }
  });
});

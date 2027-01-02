import { evaluatorLabels } from "./screen-labels";
import { randomUUID } from "node:crypto";
import {
  candidateEvaluations,
  matchCards,
  evaluationRequestItems,
  evaluationRequests,
  impressions,
  jobEvaluationForms,
  jobs,
  listEvaluationRequestsPage,
  notificationDeliveries,
  organizations,
  orgMemberships,
  persons,
  requestEvaluation,
  saveEvaluationRequestItem,
  saveJobPeople,
  setJobAssigneeOnly,
} from "@matchwire/db";
import {
  createTestDb,
  seedJob as seedTestJob,
  first,
  surfaceForTest,
  type TestDb,
  truncateAll,
} from "@matchwire/db/testing";
import {
  evaluationRequestPageEntrySchema,
  evaluationRequestSchema,
  jobEvalAspectSchema,
  type ViewerContext,
  CANDIDATE_PROFILE_VERSION,
  type CandidateProfile,
  JOB_POSTING_VERSION,
} from "@matchwire/schema";
import type { Client } from "@modelcontextprotocol/client";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import {
  cancelEvaluationRequestTool,
  getEvaluationRequestTool,
  listEvaluationRequestsTool,
  requestEvaluationTool,
  saveEvaluationRequestItemTool,
} from "./evaluation-request-tools";
import { listMatchedCandidatesTool } from "./matched-candidate-tools";
import { connectTools, type ToolCallResult } from "./testing/confidential-job-world";
import type { ToolContext } from "./tool";
import { toolErrorEnvelopeOf } from "./tool-error";

/**
 * With a real database, the five evaluation-request tools delegate to their
 * choke points. The three writes are decided by the credential alone. Visibility,
 * cancel rights, the evaluator-only item write, the answer→aspect pairing,
 * cursor decode, and every no-oracle refusal shape are seam-owned; persona
 * binding (ADR-0105 `ifBound`) is the wrapper's, asserted per subject axis.
 * Ids/statuses/counts only — asserted as an impressions 0-delta, never
 * assumed.
 */

const EVALUATION_REQUEST_TOOLS = [
  requestEvaluationTool,
  listEvaluationRequestsTool,
  getEvaluationRequestTool,
  cancelEvaluationRequestTool,
  saveEvaluationRequestItemTool,
];

const NOT_FOUND = "no such evaluation request in this organization";
const INVALID_CURSOR_MESSAGE =
  "invalid cursor: pass a nextCursor returned by a previous list_evaluation_requests " +
  "call with the same other arguments, or omit it to start from the first page";

let t: TestDb;
let viewer: ViewerContext;
let organizationId: string;
let otherOrganizationId: string;

beforeAll(async () => {
  t = await createTestDb();
});
afterAll(async () => {
  await t.drop();
});
beforeEach(async () => {
  await truncateAll(t.db);
  organizationId = first(
    await t.db.insert(organizations).values({ name: "organization A" }).returning(),
  ).id;
  otherOrganizationId = first(
    await t.db.insert(organizations).values({ name: "organization B" }).returning(),
  ).id;
  viewer = { organizationId, viewerToken: randomUUID() };
});

/** A person the organization met (a released match card on a job open to every staff member). */
async function seedPerson(name: string) {
  const person = await seedStranger(name);
  await surfaceForTest(t.db, { organizationId, personId: person.id });
  return person;
}

/** A person with no record at the organization. */
async function seedStranger(name: string, overrides: Partial<CandidateProfile> = {}) {
  return first(
    await t.db
      .insert(persons)
      .values({
        name,
        resume: { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name }, ...overrides },
      })
      .returning(),
  );
}

async function seedMember(
  role: "admin" | "member",
  name: string,
  organization: string = organizationId,
) {
  const person = await seedPerson(name);
  await t.db
    .insert(orgMemberships)
    .values({ organizationId: organization, personId: person.id, role });
  return person;
}

async function seedJob(organization: string = organizationId) {
  return first(
    await t.db
      .insert(jobs)
      .values({
        organizationId: organization,
        title: "Founding Engineer",
        posting: {
          schemaVersion: JOB_POSTING_VERSION,
          title: "Founding Engineer",
          description: "Build the marketplace.",
          hiringOrganization: { name: "matchwire" },
        },
      })
      .returning(),
  );
}

function context(overrides: Partial<ToolContext> = {}): ToolContext {
  return {
    db: t.db,
    viewer,
    credential: { scopes: ["*"], personId: null, realm: "employer" },
    ...overrides,
  };
}

async function connectedClient(ctx: ToolContext = context()) {
  return await connectTools(EVALUATION_REQUEST_TOOLS, ctx);
}

async function call(
  client: Client,
  name: string,
  args: Record<string, unknown>,
): Promise<ToolCallResult> {
  return (await client.callTool({ name, arguments: args })) as ToolCallResult;
}

const requestOf = (result: ToolCallResult) =>
  z.object({ request: evaluationRequestSchema }).parse(result.structuredContent).request;

const gotOf = (result: ToolCallResult) =>
  z
    .object({ request: evaluationRequestSchema, aspects: z.array(jobEvalAspectSchema) })
    .parse(result.structuredContent);

const filedOf = (result: ToolCallResult) =>
  z
    .object({ request: evaluationRequestSchema, notificationsPublished: z.boolean() })
    .parse(result.structuredContent);

const pageOf = (result: ToolCallResult) =>
  z
    .object({
      requests: z.array(evaluationRequestPageEntrySchema),
      nextCursor: z.string().nullable(),
    })
    .parse(result.structuredContent);

async function requestRows() {
  return await t.db.select().from(evaluationRequests);
}

async function itemRows() {
  return await t.db.select().from(evaluationRequestItems);
}

/** The job's evaluation form, written directly — the settings tab's seam is not under test here. */
function docLaneForm(aspects: string[]) {
  // Lane derivation: a manual request asks for screening, so
  // these manual-request tests seed the DOC lane the tools now read.
  return {
    doc: aspects.map((label) => ({ type: "text" as const, label, required: false })),
    interview: [],
  };
}

/** The typed `aspects` wire the doc-lane fixture yields. */
function textAspects(labels: string[]) {
  return labels.map((label) => ({ type: "text" as const, label, required: false }));
}

async function seedForm(jobId: string, aspects: string[]) {
  await t.db
    .insert(jobEvaluationForms)
    .values({ jobId, organizationId, aspects: docLaneForm(aspects) });
}

async function replaceForm(jobId: string, aspects: string[]) {
  await t.db
    .update(jobEvaluationForms)
    .set({ aspects: docLaneForm(aspects) })
    .where(eq(jobEvaluationForms.jobId, jobId));
}

/** The exposure counter — must stay 0 across every call. */
async function impressionCount() {
  return (await t.db.select().from(impressions)).length;
}

/** One standard fixture: requester (member) → evaluator (member) × 2 candidates × job. */
async function seedFixture() {
  const requester = await seedMember("member", "Requester");
  const evaluator = await seedMember("member", "Reviewer");
  const candidateA = await seedPerson("Applicant A");
  const candidateB = await seedPerson("Applicant B");
  const job = await seedJob();
  return { requester, evaluator, candidateA, candidateB, job };
}

describe("request_evaluation writes at once and notifies after persistence", () => {
  it("files the request: items dedupe, the evaluation_requested delivery lands, output = { request, notificationsPublished }", async () => {
    const { requester, evaluator, candidateA, candidateB, job } = await seedFixture();
    const { client, close } = await connectedClient();
    try {
      const result = await call(client, "request_evaluation", {
        jobId: job.id,
        requesterPersonId: requester.id,
        evaluatorPersonId: evaluator.id,
        // A raw duplicate deduplicates silently in the seam.
        personIds: [candidateA.id, candidateB.id, candidateA.id],
      });
      expect(result.isError).toBeFalsy();
      const { request, notificationsPublished } = filedOf(result);
      expect(notificationsPublished).toBe(true);
      expect(request).toMatchObject({
        jobId: job.id,
        // The filing verb is job-keyed, so its echo sits on the job seat.
        agreementId: null,
        requesterPersonId: requester.id,
        evaluatorPersonId: evaluator.id,
        status: "open",
        canceledAt: null,
      });
      // Same-instant inserts tie-break on random ids — assert the SET (the
      // seam's order contract is createdAt, not identity).
      expect(request.items).toHaveLength(2);
      expect(new Set(request.items.map((item) => item.personId))).toEqual(
        new Set([candidateA.id, candidateB.id]),
      );
      expect(request.items.every((item) => item.evaluated === false)).toBe(true);
      expect(await itemRows()).toHaveLength(2);

      const deliveries = await t.db.select().from(notificationDeliveries);
      expect(deliveries).toHaveLength(1);
      expect(first(deliveries).kind).toBe("evaluation_requested");

      // Unexposed: no candidate was shown.
      expect(await impressionCount()).toBe(0);
    } finally {
      await close();
    }
  });

  it("requests a review for a whole list of tokens and retains it if notification fails", async () => {
    const { requester, evaluator, candidateA, candidateB, job } = await seedFixture();
    const jobId = await seedTestJob(t.db, organizationId, { publishedAt: new Date() });
    const assign = (owner: string) =>
      saveJobPeople(t.db, viewer, {
        jobId,
        actorPersonId: requester.id,
        people: { owners: [owner], interviewers: [] },
      });
    await assign(requester.id);
    await setJobAssigneeOnly(t.db, viewer, {
      jobId,
      actorPersonId: requester.id,
      assigneeOnly: true,
    });
    // A match card stands only while the person's intentions keep them in matching.
    const person = await seedStranger("New match", { mobility: "actively_looking" });
    await t.db
      .insert(matchCards)
      .values({ organizationId, jobId, personId: person.id, round: 1, position: 0 });
    const { call, close } = await connectTools(
      [...EVALUATION_REQUEST_TOOLS, listMatchedCandidatesTool],
      context({ credential: { realm: "employer", personId: requester.id, scopes: ["*"] } }),
    );
    try {
      const page = z
        .object(listMatchedCandidatesTool.outputSchema)
        .parse((await call("list_matched_candidates", { jobId })).structuredContent);
      const token = first(page.candidates).personToken;
      const file = (personTokens: string[], overrides: Record<string, unknown> = {}) =>
        call("request_evaluation", {
          jobId: job.id,
          evaluatorPersonId: evaluator.id,
          personTokens,
          ...overrides,
        });
      const hundred = [
        token,
        token.toUpperCase(),
        ...Array<string>(98).fill(candidateA.subjectToken),
      ];
      const created = await file(hundred);
      expect(created.isError, created.content[0]?.text).toBeFalsy();
      const result = filedOf(created);
      expect(result.notificationsPublished).toBe(true);
      expect(result.request.items.map((i) => i.personId).sort()).toEqual(
        [person.id, candidateA.id].sort(),
      );
      expect(await t.db.select().from(notificationDeliveries)).toMatchObject([
        { kind: "evaluation_requested", recipientToken: evaluator.subjectToken },
      ]);
      const unknown = randomUUID();
      for (const [overrides, reason] of [
        [{ jobId: unknown }, "job_not_found"],
        [{ evaluatorPersonId: candidateB.id }, "evaluator_not_member"],
        [{ requesterPersonId: evaluator.id }, "persona_mismatch"],
      ] as const) {
        expect(toolErrorEnvelopeOf(await file([unknown], overrides))?.error).toMatchObject({
          reason,
        });
      }
      await assign(evaluator.id);
      const missing = await file([candidateA.subjectToken, unknown]);
      expect(toolErrorEnvelopeOf(missing)?.error).toMatchObject({ reason: "person_not_found" });
      const deleted = await seedStranger("Deleted");
      await t.db.delete(persons).where(eq(persons.id, deleted.id));
      for (const invalid of [
        token,
        deleted.subjectToken,
        (await seedStranger("Not met")).subjectToken,
        candidateA.id,
      ]) {
        const denied = await file([candidateA.subjectToken, invalid]);
        expect(denied.content).toEqual(missing.content);
        expect(denied.structuredContent).toEqual(missing.structuredContent);
      }
      expect(await itemRows()).toHaveLength(2);
      expect(await requestRows()).toHaveLength(1);
      expect(await t.db.select().from(notificationDeliveries)).toHaveLength(1);
      await t.db.execute(
        sql`ALTER TABLE notification_deliveries ADD CONSTRAINT reject_notification CHECK (false) NOT VALID`,
      );
      try {
        const filed = filedOf(await file([candidateB.subjectToken]));
        expect(filed.notificationsPublished).toBe(false);
        expect(await requestRows()).toHaveLength(2);
        expect(await itemRows()).toHaveLength(3);
        expect(await t.db.select().from(notificationDeliveries)).toHaveLength(1);
      } finally {
        await t.db.execute(
          sql`ALTER TABLE notification_deliveries DROP CONSTRAINT reject_notification`,
        );
      }
    } finally {
      await close();
    }
  });
  it("unknown job refuses with the typed envelope and zero writes", async () => {
    const { requester, evaluator, candidateA } = await seedFixture();
    const { client, close } = await connectedClient();
    try {
      const result = await call(client, "request_evaluation", {
        jobId: randomUUID(),
        requesterPersonId: requester.id,
        evaluatorPersonId: evaluator.id,
        personIds: [candidateA.id],
      });
      expect(result.isError).toBe(true);
      expect(toolErrorEnvelopeOf(result)).toMatchObject({
        error: { code: "refused", reason: "job_not_found" },
      });
      expect(await requestRows()).toHaveLength(0);
      expect(await itemRows()).toHaveLength(0);
    } finally {
      await close();
    }
  });

  it("a candidate met by another organization only, or only on an assignee-only job the caller cannot see, answers the same person_not_found envelope as an id that names no one, to a bound member and an unbound key alike, with zero writes; the job's assignee files it", async () => {
    const { requester, evaluator, candidateA, job } = await seedFixture();
    const assignee = await seedMember("member", "Hidden Staff");
    const hiddenJob = await seedJob();
    await saveJobPeople(t.db, viewer, {
      jobId: hiddenJob.id,
      actorPersonId: assignee.id,
      people: { owners: [assignee.id], interviewers: [] },
    });
    await setJobAssigneeOnly(t.db, viewer, {
      jobId: hiddenJob.id,
      assigneeOnly: true,
      actorPersonId: assignee.id,
    });
    const metElsewhere = await seedStranger("Outside Candidate");
    await surfaceForTest(t.db, { organizationId: otherOrganizationId, personId: metElsewhere.id });
    const metOnHiddenJob = await seedStranger("Hidden Candidate");
    await surfaceForTest(t.db, {
      organizationId,
      personId: metOnHiddenJob.id,
      jobId: hiddenJob.id,
    });
    for (const personId of [requester.id, null]) {
      const { client, close } = await connectedClient(
        context({ credential: { scopes: ["*"], personId, realm: "employer" } }),
      );
      try {
        const file = (candidate: string) =>
          call(client, "request_evaluation", {
            jobId: job.id,
            requesterPersonId: requester.id,
            evaluatorPersonId: evaluator.id,
            personIds: [candidateA.id, candidate],
          });
        const missing = await file(randomUUID());
        expect(missing.isError).toBe(true);
        expect(toolErrorEnvelopeOf(missing)?.error).toMatchObject({
          code: "refused",
          reason: "person_not_found",
        });
        for (const unsurfaced of [metElsewhere.id, metOnHiddenJob.id]) {
          const refused = await file(unsurfaced);
          expect(toolErrorEnvelopeOf(refused)).toEqual(toolErrorEnvelopeOf(missing));
          expect(refused.content).toEqual(missing.content);
        }

        for (const token of [metElsewhere.subjectToken, metOnHiddenJob.subjectToken]) {
          const refused = await call(client, "request_evaluation", {
            jobId: job.id,
            requesterPersonId: personId ?? assignee.id,
            evaluatorPersonId: evaluator.id,
            personTokens: [candidateA.subjectToken, token],
          });
          expect(refused.structuredContent).toEqual(missing.structuredContent);
          expect(refused.content).toEqual(missing.content);
        }
        if (personId === null) {
          // Filing in the job's assignee's name does not lend the key their sight.
          const named = await call(client, "request_evaluation", {
            jobId: job.id,
            requesterPersonId: assignee.id,
            evaluatorPersonId: evaluator.id,
            personIds: [metOnHiddenJob.id],
          });
          expect(toolErrorEnvelopeOf(named)).toEqual(toolErrorEnvelopeOf(missing));
          expect(named.content).toEqual(missing.content);
        }
      } finally {
        await close();
      }
    }
    expect(await requestRows()).toHaveLength(0);
    expect(await itemRows()).toHaveLength(0);
    expect(await t.db.select().from(notificationDeliveries)).toHaveLength(0);
    const { client, close } = await connectedClient(
      context({ credential: { scopes: ["*"], personId: assignee.id, realm: "employer" } }),
    );
    try {
      const filed = await call(client, "request_evaluation", {
        jobId: job.id,
        requesterPersonId: assignee.id,
        evaluatorPersonId: evaluator.id,
        personIds: [metOnHiddenJob.id],
      });
      expect(filed.isError).toBeFalsy();
      expect(filedOf(filed).request.items.map((item) => item.personId)).toEqual([
        metOnHiddenJob.id,
      ]);
    } finally {
      await close();
    }
  });

  it("101 raw personIds refuse at the input boundary — never the generic failure, zero writes — and the retired message field is absent from the contract", async () => {
    const { requester, evaluator, job } = await seedFixture();
    const { client, close } = await connectedClient();
    try {
      const base = {
        jobId: job.id,
        requesterPersonId: requester.id,
        evaluatorPersonId: evaluator.id,
      };
      const tooMany = await call(client, "request_evaluation", {
        ...base,
        personIds: Array.from({ length: 101 }, () => randomUUID()),
      });
      expect(tooMany.isError).toBe(true);
      expect(tooMany.content[0]?.text).not.toBe("request_evaluation failed");

      const token = randomUUID();
      for (const invalid of [
        {},
        { personIds: [token], personTokens: [token] },
        { personTokens: [] },
        { personTokens: ["bad"] },
        { personTokens: Array<string>(101).fill(token) },
      ]) {
        const result = await call(client, "request_evaluation", { ...base, ...invalid });
        expect(result.isError).toBe(true);
        expect(toolErrorEnvelopeOf(result)).toBeUndefined();
      }
      // The retired message field is gone from the wire contract: the tool
      // declares no such input, so an agent reading tools/list cannot send it.
      const listed = (await client.listTools()).tools.find(
        (tool) => tool.name === "request_evaluation",
      );
      expect(Object.keys(listed?.inputSchema.properties ?? {}).sort()).toEqual([
        "evaluatorPersonId",
        "jobId",
        "personIds",
        "personTokens",
        "requesterPersonId",
      ]);

      expect(await requestRows()).toHaveLength(0);
    } finally {
      await close();
    }
  });
});

describe("persona binding follows ADR-0105 per subject axis", () => {
  it("a bound credential acting as a different person is refused with persona_mismatch on all five tools", async () => {
    const { requester, evaluator, candidateA, job } = await seedFixture();
    const bound = await seedMember("member", "Bound User");
    const { request } = await requestEvaluation(
      t.db,
      viewer,
      { personId: null },
      {
        jobId: job.id,
        requesterPersonId: requester.id,
        evaluatorPersonId: evaluator.id,
        personIds: [candidateA.id],
      },
    );
    const { client, close } = await connectedClient(
      context({
        credential: {
          scopes: ["evaluation:read", "evaluation:write"],
          personId: bound.id,
          realm: "candidate",
        },
      }),
    );
    try {
      const calls: [string, Record<string, unknown>][] = [
        [
          "request_evaluation",
          {
            jobId: job.id,
            requesterPersonId: requester.id,
            evaluatorPersonId: evaluator.id,
            personIds: [candidateA.id],
          },
        ],
        ["list_evaluation_requests", { direction: "sent", personId: requester.id }],
        ["get_evaluation_request", { requestId: request.id, viewerPersonId: requester.id }],
        ["cancel_evaluation_request", { requestId: request.id, actorPersonId: requester.id }],
        [
          "save_evaluation_request_item",
          {
            requestId: request.id,
            personId: candidateA.id,
            actorPersonId: evaluator.id,
            grade: "A",
          },
        ],
      ];
      for (const [name, args] of calls) {
        const result = await call(client, name, args);
        expect(result.isError, `${name} must refuse`).toBe(true);
        expect(toolErrorEnvelopeOf(result)).toMatchObject({
          error: { code: "forbidden", reason: "persona_mismatch" },
        });
      }
      // The bound persona acting as ITSELF passes the binding (the seam's
      // own visibility fence then answers).
      const own = await call(client, "list_evaluation_requests", {
        direction: "sent",
        personId: bound.id,
      });
      expect(own.isError).toBeFalsy();
      expect(pageOf(own).requests).toEqual([]);
    } finally {
      await close();
    }
  });

  it("a credential without the required scope is refused with insufficient_scope; an unbound explicit-scope key passes (ifBound)", async () => {
    const { requester, evaluator, candidateA, job } = await seedFixture();
    const scopeless = await connectedClient(
      context({ credential: { scopes: ["search:read"], personId: null, realm: "employer" } }),
    );
    try {
      for (const [name, args, requiredScope] of [
        [
          "request_evaluation",
          {
            jobId: job.id,
            requesterPersonId: requester.id,
            evaluatorPersonId: evaluator.id,
            personIds: [candidateA.id],
          },
          "evaluation:write",
        ],
        [
          "list_evaluation_requests",
          { direction: "sent", personId: requester.id },
          "evaluation:read",
        ],
      ] as const) {
        const result = await call(scopeless.client, name, args as Record<string, unknown>);
        expect(result.isError).toBe(true);
        expect(toolErrorEnvelopeOf(result)).toMatchObject({
          error: { code: "forbidden", reason: "insufficient_scope", details: { requiredScope } },
        });
      }
    } finally {
      await scopeless.close();
    }

    // The unbound organization-service key (explicit evaluation scopes, no
    // persona) keeps working through the same `ifBound` behavior.
    const unbound = await connectedClient(
      context({
        credential: {
          scopes: ["evaluation:read", "evaluation:write"],
          personId: null,
          realm: "employer",
        },
      }),
    );
    try {
      const filed = await call(unbound.client, "request_evaluation", {
        jobId: job.id,
        requesterPersonId: requester.id,
        evaluatorPersonId: evaluator.id,
        personIds: [candidateA.id],
      });
      expect(filed.isError).toBeFalsy();
      expect(filedOf(filed).request.requesterPersonId).toBe(requester.id);
    } finally {
      await unbound.close();
    }
  });
});

describe("list_evaluation_requests uses keyset pagination", () => {
  it("received/sent return the web seam's row set verbatim (ISO mirror, counts, derived status)", async () => {
    const { requester, evaluator, candidateA, candidateB, job } = await seedFixture();
    const { request: listed } = await requestEvaluation(
      t.db,
      viewer,
      { personId: null },
      {
        jobId: job.id,
        requesterPersonId: requester.id,
        evaluatorPersonId: evaluator.id,
        personIds: [candidateA.id, candidateB.id],
      },
    );
    await saveEvaluationRequestItem(t.db, viewer, {
      requestId: listed.id,
      personId: candidateA.id,
      actorPersonId: evaluator.id,
      grade: "A",
      aspectAnswers: [],
      note: "",
    });
    const { client, close } = await connectedClient();
    try {
      for (const [direction, personId] of [
        ["received", evaluator.id],
        ["sent", requester.id],
      ] as const) {
        const result = await call(client, "list_evaluation_requests", { direction, personId });
        expect(result.structuredContent?.screenLabels).toEqual(evaluatorLabels);
        expect(result.content[0]?.text).toBe(JSON.stringify(result.structuredContent));
        expect(result.isError).toBeFalsy();
        const page = pageOf(result);
        // The SAME row set the /evaluation-requests page reads (one seam).
        const web = await listEvaluationRequestsPage(t.db, viewer, {
          direction,
          personId,
          limit: 20,
        });
        // The seat column rides both faces (ADR-0229).
        expect(page.requests).toEqual(
          web.entries.map((entry) => ({
            ...entry,
            createdAt: entry.createdAt.toISOString(),
            canceledAt: null,
          })),
        );
        expect(page.requests[0]).toMatchObject({
          status: "open",
          itemCount: 2,
          evaluatedCount: 1,
        });
        expect(page.nextCursor).toBeNull();
      }
      // The other direction of each person is empty — direction is real.
      const empty = await call(client, "list_evaluation_requests", {
        direction: "received",
        personId: requester.id,
      });
      expect(empty.structuredContent?.screenLabels).toEqual(evaluatorLabels);
      expect(empty.content[0]?.text).toBe(JSON.stringify(empty.structuredContent));
      const none = pageOf(empty);
      expect(none.requests).toEqual([]);
    } finally {
      await close();
    }
  });

  it("limit defaults to 20 as BEHAVIOR: 21 rows without a limit yield a 20-entry page with a live nextCursor", async () => {
    const { requester, evaluator, candidateA, job } = await seedFixture();
    for (let index = 0; index < 21; index += 1) {
      await requestEvaluation(
        t.db,
        viewer,
        { personId: null },
        {
          jobId: job.id,
          requesterPersonId: requester.id,
          evaluatorPersonId: evaluator.id,
          personIds: [candidateA.id],
        },
      );
    }
    const { client, close } = await connectedClient();
    try {
      const defaulted = pageOf(
        await call(client, "list_evaluation_requests", {
          direction: "sent",
          personId: requester.id,
        }),
      );
      expect(defaulted.requests).toHaveLength(20);
      expect(defaulted.nextCursor).not.toBeNull();
    } finally {
      await close();
    }
  });

  it("cursor round-trips through MCP input/output to a null-nextCursor final page with no overlap; limit 0/51 refuse at input", async () => {
    const { requester, evaluator, candidateA, job } = await seedFixture();
    for (let index = 0; index < 5; index += 1) {
      await requestEvaluation(
        t.db,
        viewer,
        { personId: null },
        {
          jobId: job.id,
          requesterPersonId: requester.id,
          evaluatorPersonId: evaluator.id,
          personIds: [candidateA.id],
        },
      );
    }
    const { client, close } = await connectedClient();
    try {
      const seen: string[] = [];
      let cursor: string | undefined;
      let pageCount = 0;
      do {
        const page = pageOf(
          await call(client, "list_evaluation_requests", {
            direction: "sent",
            personId: requester.id,
            limit: 2,
            ...(cursor === undefined ? {} : { cursor }),
          }),
        );
        seen.push(...page.requests.map((entry) => entry.id));
        cursor = page.nextCursor ?? undefined;
        pageCount += 1;
      } while (cursor !== undefined && pageCount < 10);
      expect(pageCount).toBe(3);
      expect(new Set(seen).size).toBe(5);

      for (const limit of [0, 51]) {
        const rejected = await call(client, "list_evaluation_requests", {
          direction: "sent",
          personId: requester.id,
          limit,
        });
        expect(rejected.isError).toBe(true);
        expect(rejected.content[0]?.text).not.toBe("list_evaluation_requests failed");
      }
    } finally {
      await close();
    }
  });

  it("a malformed cursor yields the ONE stable message + refused/invalid_cursor, never a raw error", async () => {
    const { requester } = await seedFixture();
    const { client, close } = await connectedClient();
    try {
      const malformed = [
        "not-base64url!!",
        Buffer.from("{}", "utf8").toString("base64url"),
        Buffer.from(JSON.stringify({ createdAt: "yesterday", id: requester.id })).toString(
          "base64url",
        ),
      ];
      const messages = new Set<string>();
      for (const cursor of malformed) {
        const result = await call(client, "list_evaluation_requests", {
          direction: "sent",
          personId: requester.id,
          cursor,
        });
        expect(result.isError).toBe(true);
        messages.add(result.content[0]?.text ?? "");
        expect(toolErrorEnvelopeOf(result)).toMatchObject({
          error: { code: "refused", reason: "invalid_cursor" },
        });
      }
      expect(messages).toEqual(new Set([INVALID_CURSOR_MESSAGE]));
    } finally {
      await close();
    }
  });

  it("unknown person and cross-organization credential get the byte-identical refusal (no oracle)", async () => {
    // Neither person belongs to the organization. Different errors could reveal who has an
    // account.
    const { requester, evaluator, candidateA, job } = await seedFixture();
    await requestEvaluation(
      t.db,
      viewer,
      { personId: null },
      {
        jobId: job.id,
        requesterPersonId: requester.id,
        evaluatorPersonId: evaluator.id,
        personIds: [candidateA.id],
      },
    );
    const otherViewer: ViewerContext = {
      organizationId: otherOrganizationId,
      viewerToken: randomUUID(),
    };
    const { client, close } = await connectedClient();
    const foreign = await connectedClient(context({ viewer: otherViewer }));
    try {
      const unknown = await call(client, "list_evaluation_requests", {
        direction: "sent",
        personId: randomUUID(),
      });
      const crossOrg = await call(foreign.client, "list_evaluation_requests", {
        direction: "sent",
        personId: requester.id,
      });
      expect(unknown.isError).toBe(true);
      expect(toolErrorEnvelopeOf(unknown)).toEqual({
        error: {
          code: "forbidden",
          reason: "subject_not_member",
          details: { requiredScope: "evaluation:read" },
        },
      });
      expect(crossOrg.structuredContent).toEqual(unknown.structuredContent);
      expect(crossOrg.content).toEqual(unknown.content);
    } finally {
      await foreign.close();
      await close();
    }
  });
});

describe("get_evaluation_request is limited to requester, evaluator, and admin", () => {
  it("requester, evaluator, and an admin fetch the same request; unrelated member, cross-organization, and unknown id get ONE indistinguishable not_found", async () => {
    const { requester, evaluator, candidateA, job } = await seedFixture();
    const admin = await seedMember("admin", "Administrator");
    const unrelated = await seedMember("member", "Unrelated");
    const { request } = await requestEvaluation(
      t.db,
      viewer,
      { personId: null },
      {
        jobId: job.id,
        requesterPersonId: requester.id,
        evaluatorPersonId: evaluator.id,
        personIds: [candidateA.id],
      },
    );
    const { client, close } = await connectedClient();
    try {
      for (const viewerPersonId of [requester.id, evaluator.id, admin.id]) {
        const result = await call(client, "get_evaluation_request", {
          requestId: request.id,
          viewerPersonId,
        });
        expect(result.isError).toBeFalsy();
        // The seat column rides both faces (ADR-0229): the tool's request IS
        // the seam's record.
        expect(requestOf(result)).toEqual(request);
        // What the evaluation page opens with, beside the record.
        expect(result.structuredContent).toMatchObject({
          jobTitle: "Founding Engineer",
          requesterName: requester.name,
          interviewStartsAt: null,
        });
      }

      const refusals = [
        await call(client, "get_evaluation_request", {
          requestId: request.id,
          viewerPersonId: unrelated.id,
        }),
        await call(client, "get_evaluation_request", {
          requestId: randomUUID(),
          viewerPersonId: requester.id,
        }),
      ];
      const otherViewer: ViewerContext = {
        organizationId: otherOrganizationId,
        viewerToken: randomUUID(),
      };
      const foreign = await connectedClient(context({ viewer: otherViewer }));
      try {
        const foreignAdmin = await seedMember(
          "admin",
          "Outside Administrator",
          otherOrganizationId,
        );
        refusals.push(
          await call(foreign.client, "get_evaluation_request", {
            requestId: request.id,
            viewerPersonId: foreignAdmin.id,
          }),
        );
      } finally {
        await foreign.close();
      }
      for (const refusal of refusals) {
        expect(refusal.isError).toBe(true);
        // Byte-identical message AND envelope across all three shapes.
        expect(refusal.content[0]?.text).toBe(NOT_FOUND);
        expect(toolErrorEnvelopeOf(refusal)).toEqual({ error: { code: "not_found" } });
      }
    } finally {
      await close();
    }
  });
});

describe("cancel_evaluation_request is a requester-or-admin one-shot", () => {
  it("the evaluator refuses not_requester", async () => {
    const { requester, evaluator, candidateA, job } = await seedFixture();
    const one = (
      await requestEvaluation(
        t.db,
        viewer,
        { personId: null },
        {
          jobId: job.id,
          requesterPersonId: requester.id,
          evaluatorPersonId: evaluator.id,
          personIds: [candidateA.id],
        },
      )
    ).request;
    const { client, close } = await connectedClient();
    try {
      // The evaluator holds no cancel right — the seam's person-axis fence.
      const evaluatorTry = await call(client, "cancel_evaluation_request", {
        requestId: one.id,
        actorPersonId: evaluator.id,
      });
      expect(evaluatorTry.isError).toBe(true);
      expect(toolErrorEnvelopeOf(evaluatorTry)).toMatchObject({
        error: { code: "refused", reason: "not_requester" },
      });

      const unknown = await call(client, "cancel_evaluation_request", {
        requestId: randomUUID(),
        actorPersonId: requester.id,
      });
      expect(unknown.isError).toBe(true);
      expect(unknown.content[0]?.text).toBe(NOT_FOUND);
      expect(toolErrorEnvelopeOf(unknown)).toEqual({ error: { code: "not_found" } });
    } finally {
      await close();
    }
  });

  it("a person now in the evaluator seat cancels a request they filed: the seat admits the tool and the requester's right answers", async () => {
    const { requester, evaluator, candidateA, job } = await seedFixture();
    const filed = (
      await requestEvaluation(
        t.db,
        viewer,
        { personId: null },
        {
          jobId: job.id,
          requesterPersonId: requester.id,
          evaluatorPersonId: evaluator.id,
          personIds: [candidateA.id],
        },
      )
    ).request;
    // The requester's seat changes after the request was filed.
    const moved = await t.db
      .update(orgMemberships)
      .set({ role: "evaluator" })
      .where(eq(orgMemberships.personId, requester.id))
      .returning({ role: orgMemberships.role });
    // The change reached the one membership: without it the case would show a member's cancel.
    expect(moved).toEqual([{ role: "evaluator" }]);
    const { client, close } = await connectedClient(
      context({ credential: { scopes: ["*"], personId: requester.id, realm: "employer" } }),
    );
    try {
      const canceled = await call(client, "cancel_evaluation_request", {
        requestId: filed.id,
        actorPersonId: requester.id,
      });
      expect(canceled.isError).not.toBe(true);
      expect(canceled.structuredContent).toMatchObject({
        request: { id: filed.id, status: "canceled" },
      });
    } finally {
      await close();
    }
  });
});

describe("zero exposure across the five tools (ADR-0072)", () => {
  it("a full lifecycle writes 0 impressions", async () => {
    const { requester, evaluator, candidateA, job } = await seedFixture();
    const { client, close } = await connectedClient();
    try {
      const filed = filedOf(
        await call(client, "request_evaluation", {
          jobId: job.id,
          requesterPersonId: requester.id,
          evaluatorPersonId: evaluator.id,
          personIds: [candidateA.id],
        }),
      );
      await call(client, "list_evaluation_requests", {
        direction: "received",
        personId: evaluator.id,
      });
      await call(client, "get_evaluation_request", {
        requestId: filed.request.id,
        viewerPersonId: evaluator.id,
      });
      await call(client, "save_evaluation_request_item", {
        requestId: filed.request.id,
        personId: candidateA.id,
        actorPersonId: evaluator.id,
        grade: "A",
        note: "Do not mention candidate details.",
      });
      await call(client, "cancel_evaluation_request", {
        requestId: filed.request.id,
        actorPersonId: requester.id,
      });
      // Ids, statuses, and counts only — no candidate was shown.
      expect(await impressionCount()).toBe(0);
    } finally {
      await close();
    }
  });
});

describe("save_evaluation_request_item is the evaluator's whole-state save through the seam", () => {
  const FORM = ["Field work and incident response", "Long-term operations"];

  async function fileRequest(fixture: Awaited<ReturnType<typeof seedFixture>>) {
    const { request } = await requestEvaluation(
      t.db,
      viewer,
      { personId: null },
      {
        jobId: fixture.job.id,
        requesterPersonId: fixture.requester.id,
        evaluatorPersonId: fixture.evaluator.id,
        personIds: [fixture.candidateA.id, fixture.candidateB.id],
      },
    );
    return request;
  }

  it("saves grade + indexed aspect answers + note: texts come from the job's form, nothing is exposed, the organization row stays empty", async () => {
    const fixture = await seedFixture();
    const { evaluator, candidateA, job } = fixture;
    await seedForm(job.id, FORM);
    const request = await fileRequest(fixture);
    const { client, close } = await connectedClient();
    try {
      const before = await impressionCount();
      const result = await call(client, "save_evaluation_request_item", {
        requestId: request.id,
        personId: candidateA.id,
        actorPersonId: evaluator.id,
        grade: "A",
        aspectAnswers: [{ type: "text", answer: "S" }, null],
        note: "Specific incident response experience.",
      });
      expect(result.isError).toBeFalsy();
      const saved = requestOf(result);
      expect(saved.id).toBe(request.id);
      const item = saved.items.find((entry) => entry.personId === candidateA.id);
      expect(item?.evaluated).toBe(true);
      expect(item?.evaluation).toMatchObject({
        grade: "A",
        aspectAnswers: [{ aspect: FORM[0], type: "text", answer: "S" }],
        note: "Specific incident response experience.",
      });
      expect(typeof item?.evaluation?.evaluatedAt).toBe("string");
      // The other item is untouched; status stays open (one of two evaluated).
      expect(saved.items.find((entry) => entry.personId !== candidateA.id)?.evaluated).toBe(false);
      expect(saved.status).toBe("open");

      expect(await impressionCount()).toBe(before);
      expect(await t.db.select().from(candidateEvaluations)).toHaveLength(0);
    } finally {
      await close();
    }
  });

  it("a re-save replaces the whole state: omitted aspectAnswers/note read blank/empty, evaluatedAt keeps its first value, and the same input again changes nothing (idempotent)", async () => {
    const fixture = await seedFixture();
    const { evaluator, candidateA, job } = fixture;
    await seedForm(job.id, FORM);
    const request = await fileRequest(fixture);
    const { client, close } = await connectedClient();
    try {
      const initial = requestOf(
        await call(client, "save_evaluation_request_item", {
          requestId: request.id,
          personId: candidateA.id,
          actorPersonId: evaluator.id,
          grade: "A",
          aspectAnswers: [
            { type: "text", answer: "S" },
            { type: "text", answer: "B" },
          ],
          note: "First time.",
        }),
      );
      const firstEvaluatedAt = initial.items.find((entry) => entry.personId === candidateA.id)
        ?.evaluation?.evaluatedAt;
      expect(typeof firstEvaluatedAt).toBe("string");

      const resave = async () =>
        requestOf(
          await call(client, "save_evaluation_request_item", {
            requestId: request.id,
            personId: candidateA.id,
            actorPersonId: evaluator.id,
            grade: "S",
          }),
        );
      const second = await resave();
      expect(second.items.find((entry) => entry.personId === candidateA.id)?.evaluation).toEqual({
        grade: "S",
        aspectAnswers: [],
        note: "",
        evaluatedAt: firstEvaluatedAt,
      });

      // The same input again changes nothing.
      const third = await resave();
      expect(third).toEqual(second);
    } finally {
      await close();
    }
  });

  it("get_evaluation_request returns the job's CURRENT aspects in form order ([] without a form); a later form change moves aspects and leaves the saved snapshot alone", async () => {
    const fixture = await seedFixture();
    const { evaluator, candidateA, job } = fixture;
    const request = await fileRequest(fixture);
    const { client, close } = await connectedClient();
    try {
      const read = () =>
        call(client, "get_evaluation_request", {
          requestId: request.id,
          viewerPersonId: evaluator.id,
        });
      expect(gotOf(await read()).aspects).toEqual([]);

      await seedForm(job.id, FORM);
      expect(gotOf(await read()).aspects).toEqual(textAspects(FORM));

      await call(client, "save_evaluation_request_item", {
        requestId: request.id,
        personId: candidateA.id,
        actorPersonId: evaluator.id,
        grade: "B",
        aspectAnswers: [
          { type: "text", answer: "A" },
          { type: "text", answer: "A" },
        ],
      });
      await replaceForm(job.id, [...FORM, "Explaining to the team"]);
      const after = gotOf(await read());
      expect(after.aspects).toEqual(textAspects([...FORM, "Explaining to the team"]));
      expect(
        after.request.items.find((entry) => entry.personId === candidateA.id)?.evaluation
          ?.aspectAnswers,
      ).toEqual([
        { aspect: FORM[0], type: "text", answer: "A" },
        { aspect: FORM[1], type: "text", answer: "A" },
      ]);
    } finally {
      await close();
    }
  });

  it("the requester refuses not_evaluator; an unknown id gets ONE not_found — all zero writes", async () => {
    const fixture = await seedFixture();
    const { requester, evaluator, candidateA, job } = fixture;
    await seedForm(job.id, FORM);
    const request = await fileRequest(fixture);
    const { client, close } = await connectedClient();
    try {
      const base = {
        requestId: request.id,
        personId: candidateA.id,
        actorPersonId: evaluator.id,
        grade: "A",
        aspectAnswers: [
          { type: "text", answer: "S" },
          { type: "text", answer: "B" },
        ],
        note: "Must not be written.",
      };
      const result = await call(client, "save_evaluation_request_item", {
        ...base,
        actorPersonId: requester.id,
      });
      expect(result.isError).toBe(true);
      expect(toolErrorEnvelopeOf(result)).toMatchObject({
        error: { code: "refused", reason: "not_evaluator" },
      });

      const refusal = await call(client, "save_evaluation_request_item", {
        ...base,
        requestId: randomUUID(),
      });
      expect(refusal.isError).toBe(true);
      expect(refusal.content[0]?.text).toBe(NOT_FOUND);
      expect(toolErrorEnvelopeOf(refusal)).toEqual({ error: { code: "not_found" } });

      expect((await itemRows()).every((row) => row.evaluatedAt === null)).toBe(true);
    } finally {
      await close();
    }
  });

  it("answer-vs-definition refusals ride the tool grammar (AC7): required_unanswered with details.missingIndices — zero writes", async () => {
    const fixture = await seedFixture();
    const { evaluator, candidateA, job } = fixture;
    // A typed doc lane: required choice + optional multi.
    await t.db.insert(jobEvaluationForms).values({
      jobId: job.id,
      organizationId,
      aspects: {
        doc: [
          {
            type: "choice",
            label: "Screening impression",
            required: true,
            options: ["Want to meet", "Decline"],
          },
          {
            type: "multi",
            label: "Points to check",
            required: false,
            options: ["Experience level", "Goals"],
          },
        ],
        interview: [],
      },
    });
    const request = await fileRequest(fixture);
    const { client, close } = await connectedClient();
    try {
      const base = {
        requestId: request.id,
        personId: candidateA.id,
        actorPersonId: evaluator.id,
        grade: "A",
      };
      const blank = await call(client, "save_evaluation_request_item", {
        ...base,
        aspectAnswers: [null, { type: "multi", answer: ["Goals"] }],
      });
      expect(blank.isError).toBe(true);
      expect(toolErrorEnvelopeOf(blank)).toMatchObject({
        error: {
          code: "refused",
          reason: "required_unanswered",
          details: { missingIndices: [0] },
        },
      });
      expect((await itemRows()).every((row) => row.evaluatedAt === null)).toBe(true);
    } finally {
      await close();
    }
  });

  it("aspectLabels hold each answer to the aspect of its name: a form reordered after the read saves under the right names, a deleted answered aspect refuses aspects_changed with zero writes, and more answers than labels is a contract violation", async () => {
    const fixture = await seedFixture();
    const { evaluator, candidateA, job } = fixture;
    await seedForm(job.id, ["Technical depth", "Concerns"]);
    const request = await fileRequest(fixture);
    const { client, close } = await connectedClient();
    try {
      const read = await call(client, "get_evaluation_request", {
        requestId: request.id,
        viewerPersonId: evaluator.id,
      });
      const aspectLabels = gotOf(read).aspects.map((aspect) => aspect.label);
      expect(aspectLabels).toEqual(["Technical depth", "Concerns"]);
      const answered = {
        requestId: request.id,
        personId: candidateA.id,
        actorPersonId: evaluator.id,
        grade: "A",
        aspectAnswers: [
          { type: "text", answer: "Depth answer" },
          { type: "text", answer: "Concerns answer" },
        ],
        aspectLabels,
      };

      const tooMany = await call(client, "save_evaluation_request_item", {
        ...answered,
        aspectLabels: ["Technical depth"],
      });
      expect(tooMany.isError).toBe(true);
      // An input error the caller can read — not a refusal, not an internal failure.
      expect(tooMany.content[0]?.text).toContain("more answers than aspect labels");

      // The answered first aspect is deleted after the read.
      await replaceForm(job.id, ["Concerns"]);
      const gone = await call(client, "save_evaluation_request_item", answered);
      expect(gone.isError).toBe(true);
      expect(toolErrorEnvelopeOf(gone)).toMatchObject({
        error: { code: "refused", reason: "aspects_changed" },
      });
      expect((await itemRows()).every((row) => row.evaluatedAt === null)).toBe(true);

      // The two aspects are reordered after the read.
      await replaceForm(job.id, ["Concerns", "Technical depth"]);
      const saved = await call(client, "save_evaluation_request_item", answered);
      expect(saved.isError).toBeFalsy();
      const item = requestOf(saved).items.find((entry) => entry.personId === candidateA.id);
      expect(item?.evaluation?.aspectAnswers).toEqual([
        { aspect: "Concerns", type: "text", answer: "Concerns answer" },
        { aspect: "Technical depth", type: "text", answer: "Depth answer" },
      ]);
    } finally {
      await close();
    }
  });

  it("contract violations — grade X, 11 aspect answers, a 301-char note, a garbage request id — refuse at the tool boundary before the handler, zero writes", async () => {
    const fixture = await seedFixture();
    const { evaluator, candidateA, job } = fixture;
    await seedForm(job.id, FORM);
    const request = await fileRequest(fixture);
    const { client, close } = await connectedClient();
    try {
      const base = {
        requestId: request.id,
        personId: candidateA.id,
        actorPersonId: evaluator.id,
        grade: "A",
      };
      for (const override of [
        { grade: "X" },
        { aspectAnswers: Array.from({ length: 11 }, () => ({ type: "text", answer: "S" })) },
        // The retired grade wire: bare S/A/B strings no longer parse.
        { aspectAnswers: ["S", "B"] },
        { note: "a".repeat(301) },
        { requestId: "not-a-uuid" },
      ]) {
        const result = await call(client, "save_evaluation_request_item", { ...base, ...override });
        expect(result.isError, JSON.stringify(override).slice(0, 40)).toBe(true);
        // Input validation, never the generic handler failure.
        expect(result.content[0]?.text).toContain("Input validation error");
        expect(result.content[0]?.text).not.toBe("save_evaluation_request_item failed");
      }
      expect((await itemRows()).every((row) => row.evaluatedAt === null)).toBe(true);
    } finally {
      await close();
    }
  });

  it("authorization follows ifBoundElseMember: persona_mismatch for a bound stranger, insufficient_scope without evaluation:write, subject_not_member for a non-member actor, and an unbound explicit-scope key acting as the evaluator passes", async () => {
    const fixture = await seedFixture();
    const { evaluator, candidateA, job } = fixture;
    const bound = await seedMember("member", "Bound User");
    const nonMember = await seedPerson("Nonmember");
    await seedForm(job.id, FORM);
    const request = await fileRequest(fixture);
    const args = {
      requestId: request.id,
      personId: candidateA.id,
      actorPersonId: evaluator.id,
      grade: "S",
      aspectAnswers: [
        { type: "text", answer: "S" },
        { type: "text", answer: "S" },
      ],
    };

    const boundClient = await connectedClient(
      context({
        credential: {
          scopes: ["evaluation:read", "evaluation:write"],
          personId: bound.id,
          realm: "employer",
        },
      }),
    );
    try {
      const result = await call(boundClient.client, "save_evaluation_request_item", args);
      expect(result.isError).toBe(true);
      expect(toolErrorEnvelopeOf(result)).toMatchObject({
        error: { code: "forbidden", reason: "persona_mismatch" },
      });
    } finally {
      await boundClient.close();
    }

    const readOnly = await connectedClient(
      context({ credential: { scopes: ["evaluation:read"], personId: null, realm: "employer" } }),
    );
    try {
      const result = await call(readOnly.client, "save_evaluation_request_item", args);
      expect(result.isError).toBe(true);
      expect(toolErrorEnvelopeOf(result)).toMatchObject({
        error: {
          code: "forbidden",
          reason: "insufficient_scope",
          details: { requiredScope: "evaluation:write" },
        },
      });
    } finally {
      await readOnly.close();
    }

    const unbound = await connectedClient(
      context({
        credential: {
          scopes: ["evaluation:read", "evaluation:write"],
          personId: null,
          realm: "employer",
        },
      }),
    );
    try {
      const stranger = await call(unbound.client, "save_evaluation_request_item", {
        ...args,
        actorPersonId: nonMember.id,
      });
      expect(stranger.isError).toBe(true);
      expect(toolErrorEnvelopeOf(stranger)).toMatchObject({
        error: { code: "forbidden", reason: "subject_not_member" },
      });
      expect((await itemRows()).every((row) => row.evaluatedAt === null)).toBe(true);

      const passed = await call(unbound.client, "save_evaluation_request_item", args);
      expect(passed.isError).toBeFalsy();
      expect(
        requestOf(passed).items.find((entry) => entry.personId === candidateA.id)?.evaluated,
      ).toBe(true);
    } finally {
      await unbound.close();
    }
  });
});

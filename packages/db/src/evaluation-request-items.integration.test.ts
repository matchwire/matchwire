import { randomUUID } from "node:crypto";
import {
  resolveEvaluationRequestStatus,
  CANDIDATE_PROFILE_VERSION,
  JOB_POSTING_VERSION,
} from "@matchwire/schema";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { countOpenDecisionsFor, listEmployerDecisionsPage } from "./decision-queue";
import {
  cancelEvaluationRequest,
  EvaluationRequestRefusedError,
  getEvaluationRequest,
  listEvaluationRequestsPage,
  openEvaluationRequestsFor,
  requestEvaluation,
  saveEvaluationRequestItem,
  saveEvaluationRequestItemAnswers,
} from "./evaluation-requests";
import { saveCandidateEvaluation } from "./evaluations";
import { saveJobPeople } from "./job-staff";
import {
  candidateEvaluations,
  evaluationRequestItems,
  evaluationRequests,
  jobEvaluationForms,
  jobs,
  organizations,
  orgMemberships,
  persons,
} from "./schema";
import { createTestDb, first, surfaceForTest, type TestDb, truncateAll } from "./testing/harness";

/**
 * The request item as the evaluation's home: only the
 * evaluator writes it, the organization-level quick grade is untouched, and
 * the three readers of
 * "is this request still open" — the pure fold, the queue's SQL arm, and the
 * open-request read — answer alike.
 */

let t: TestDb;
let organizationId: string;
const context = () => ({ organizationId });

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
});

async function seedPerson(name: string) {
  return first(
    await t.db
      .insert(persons)
      .values({
        name,
        // biome-ignore lint/suspicious/noExplicitAny: test fixture resume.
        resume: { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name } } as any,
      })
      .returning(),
  );
}

async function seedMember(name: string, role: "admin" | "member" = "member") {
  const person = await seedPerson(name);
  await t.db.insert(orgMemberships).values({ organizationId, personId: person.id, role });
  return person;
}

async function seedFixture() {
  const requester = await seedMember("Requester");
  const evaluator = await seedMember("Evaluator");
  const admin = await seedMember("Admin", "admin");
  const candidateA = await seedPerson("Candidate A");
  const candidateB = await seedPerson("Candidate B");
  const job = first(
    await t.db
      .insert(jobs)
      .values({
        organizationId,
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
  await saveJobPeople(t.db, context(), {
    jobId: job.id,
    actorPersonId: requester.id,
    people: { owners: [requester.id], interviewers: [] },
  });
  for (const candidate of [candidateA, candidateB]) {
    await surfaceForTest(t.db, { organizationId, personId: candidate.id, jobId: job.id });
  }
  const { request } = await requestEvaluation(
    t.db,
    context(),
    { personId: requester.id },
    {
      jobId: job.id,
      requesterPersonId: requester.id,
      evaluatorPersonId: evaluator.id,
      personIds: [candidateA.id, candidateB.id],
    },
  );
  return { requester, evaluator, admin, candidateA, candidateB, job, request };
}

async function expectRefusal(promise: Promise<unknown>, reason: string): Promise<void> {
  const error = await promise.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(EvaluationRequestRefusedError);
  expect((error as EvaluationRequestRefusedError).reason).toBe(reason);
}

describe("saveEvaluationRequestItem (AC5)", () => {
  it("the evaluator saves grade + typed aspect answers + note; evaluated_at is stamped once; the organization row stays untouched", async () => {
    const { evaluator, candidateA, request } = await seedFixture();
    const saved = await saveEvaluationRequestItem(t.db, context(), {
      requestId: request.id,
      personId: candidateA.id,
      actorPersonId: evaluator.id,
      grade: "A",
      // Unanswered aspects carry NO entry — only what was answered saves.
      aspectAnswers: [
        {
          aspect: "Field work and incident response",
          type: "text",
          answer: "Can prioritize recovery",
        },
        { aspect: "Spoken languages", type: "multi", answer: ["Go", "TypeScript"] },
      ],
      note: "Specific incident response experience.",
    });
    const item = saved.items.find((entry) => entry.personId === candidateA.id);
    expect(item?.evaluated).toBe(true);
    expect(item?.evaluation).toMatchObject({
      grade: "A",
      aspectAnswers: [
        {
          aspect: "Field work and incident response",
          type: "text",
          answer: "Can prioritize recovery",
        },
        { aspect: "Spoken languages", type: "multi", answer: ["Go", "TypeScript"] },
      ],
      note: "Specific incident response experience.",
    });
    const firstStamp = item?.evaluation?.evaluatedAt;
    expect(typeof firstStamp).toBe("string");
    expect(saved.status).toBe("open");

    // Re-save: values move, the stamp does not.
    const again = await saveEvaluationRequestItem(t.db, context(), {
      requestId: request.id,
      personId: candidateA.id,
      actorPersonId: evaluator.id,
      grade: "S",
      aspectAnswers: [],
      note: "Reevaluation",
    });
    const reItem = again.items.find((entry) => entry.personId === candidateA.id);
    expect(reItem?.evaluation).toMatchObject({
      grade: "S",
      note: "Reevaluation",
      aspectAnswers: [],
    });
    expect(reItem?.evaluation?.evaluatedAt).toBe(firstStamp);

    // The organization-level quick grade is a different row, never written here.
    expect(await t.db.select().from(candidateEvaluations)).toEqual([]);
  });

  it("refuses everyone but the evaluator (not_evaluator — requester and admin alike), a canceled request, a person outside the items, and unknown ids — zero writes", async () => {
    const { requester, evaluator, admin, candidateA, request } = await seedFixture();
    const stranger = await seedPerson("Stranger");
    const attempt = (actorPersonId: string, personId = candidateA.id, requestId = request.id) =>
      saveEvaluationRequestItem(t.db, context(), {
        requestId,
        personId,
        actorPersonId,
        grade: "B",
        aspectAnswers: [],
        note: "",
      });
    await expectRefusal(attempt(requester.id), "not_evaluator");
    await expectRefusal(attempt(admin.id), "not_evaluator");
    await expectRefusal(attempt(evaluator.id, stranger.id), "person_not_found");
    await expectRefusal(attempt(evaluator.id, candidateA.id, randomUUID()), "request_not_found");
    await expectRefusal(attempt(evaluator.id, candidateA.id, "garbage"), "request_not_found");
    await cancelEvaluationRequest(t.db, context(), {
      requestId: request.id,
      actorPersonId: requester.id,
    });
    await expectRefusal(attempt(evaluator.id), "already_canceled");
    const items = await t.db.select().from(evaluationRequestItems);
    expect(items.every((item) => item.evaluatedAt === null && item.grade === null)).toBe(true);
  });

  it("refuses a malformed grade, an over-ceiling note, or an empty answer entry at the contract, before any read", async () => {
    const { evaluator, candidateA, request } = await seedFixture();
    await expect(
      saveEvaluationRequestItem(t.db, context(), {
        requestId: request.id,
        personId: candidateA.id,
        actorPersonId: evaluator.id,
        grade: "X" as "S",
        aspectAnswers: [],
        note: "",
      }),
    ).rejects.toThrow();
    await expect(
      saveEvaluationRequestItem(t.db, context(), {
        requestId: request.id,
        personId: candidateA.id,
        actorPersonId: evaluator.id,
        grade: "A",
        aspectAnswers: [],
        note: "a".repeat(301),
      }),
    ).rejects.toThrow();
    // A fabricated blank: an empty text answer and an empty multi pick both
    // refuse — "answered nothing" must stay an ABSENT entry, never a row.
    await expect(
      saveEvaluationRequestItem(t.db, context(), {
        requestId: request.id,
        personId: candidateA.id,
        actorPersonId: evaluator.id,
        grade: "A",
        aspectAnswers: [{ aspect: "Collaboration", type: "text", answer: "" }],
        note: "",
      }),
    ).rejects.toThrow();
    await expect(
      saveEvaluationRequestItem(t.db, context(), {
        requestId: request.id,
        personId: candidateA.id,
        actorPersonId: evaluator.id,
        grade: "A",
        aspectAnswers: [{ aspect: "Collaboration", type: "multi", answer: [] }],
        note: "",
      }),
    ).rejects.toThrow();
    const items = await t.db.select().from(evaluationRequestItems);
    expect(items.every((item) => item.evaluatedAt === null)).toBe(true);
  });
});

describe("completion derivation agrees across its three readers (AC6)", () => {
  it("the pure fold, the queue's evaluate arm, and the open-request read flip together on evaluated_at — and the organization quick grade moves none of them", async () => {
    const { evaluator, candidateA, candidateB, request } = await seedFixture();
    const readers = async () => {
      const detail = await getEvaluationRequest(t.db, context(), {
        requestId: request.id,
        viewerPersonId: evaluator.id,
      });
      if (detail === undefined) throw new Error("request vanished");
      const fold = resolveEvaluationRequestStatus({
        canceledAt: detail.canceledAt,
        items: detail.items,
      });
      const queue = await listEmployerDecisionsPage(t.db, context(), {
        personId: evaluator.id,
        limit: 10,
      });
      const queued = queue.entries.some(
        (entry) => entry.kind === "evaluate" && entry.ref === request.id,
      );
      const open = await openEvaluationRequestsFor(t.db, context(), {
        personIds: [candidateA.id, candidateB.id],
        viewerPersonId: evaluator.id,
      });
      const page = await listEvaluationRequestsPage(t.db, context(), {
        direction: "received",
        personId: evaluator.id,
        limit: 10,
      });
      const receivedRequest = page.entries[0];
      return {
        fold,
        detail: detail.status,
        page: receivedRequest?.status,
        evaluatedCount: receivedRequest?.evaluatedCount,
        queued,
        openCount: await countOpenDecisionsFor(t.db, context(), evaluator.id),
        openFor: [...open.keys()].sort(),
      };
    };
    const both = [candidateA.id, candidateB.id].sort();
    expect(await readers()).toEqual({
      fold: "open",
      detail: "open",
      page: "open",
      evaluatedCount: 0,
      queued: true,
      openCount: 1,
      openFor: both,
    });

    // The organization quick grade for both candidates: nothing moves.
    for (const personId of [candidateA.id, candidateB.id]) {
      await saveCandidateEvaluation(
        t.db,
        context(),
        { personId: null },
        {
          personId,
          grade: "S",
        },
      );
    }
    expect(await readers()).toEqual({
      fold: "open",
      detail: "open",
      page: "open",
      evaluatedCount: 0,
      queued: true,
      openCount: 1,
      openFor: both,
    });

    await saveEvaluationRequestItem(t.db, context(), {
      requestId: request.id,
      personId: candidateA.id,
      actorPersonId: evaluator.id,
      grade: "A",
      aspectAnswers: [],
      note: "",
    });
    expect(await readers()).toEqual({
      fold: "open",
      detail: "open",
      page: "open",
      evaluatedCount: 1,
      queued: true,
      openCount: 1,
      openFor: [candidateB.id],
    });

    await saveEvaluationRequestItem(t.db, context(), {
      requestId: request.id,
      personId: candidateB.id,
      actorPersonId: evaluator.id,
      grade: null,
      aspectAnswers: [],
      note: "Decision pending",
    });
    expect(await readers()).toEqual({
      fold: "completed",
      detail: "completed",
      page: "completed",
      evaluatedCount: 2,
      queued: false,
      openCount: 0,
      openFor: [],
    });
  });
});

describe("saveEvaluationRequestItemAnswers pairs typed answers with the request lane's CURRENT form (AC3)", () => {
  /** The job's evaluation form; a lane left out holds no aspects. */
  async function seedForm(
    jobId: string,
    lanes: {
      doc?: Array<
        | { type: "choice" | "multi"; label: string; required: boolean; options: string[] }
        | { type: "text"; label: string; required: boolean }
      >;
      interview?: Array<{ type: "text"; label: string; required: boolean }>;
    },
  ) {
    await t.db.insert(jobEvaluationForms).values({
      jobId,
      organizationId,
      aspects: { doc: lanes.doc ?? [], interview: lanes.interview ?? [] },
    });
  }

  const TYPED_DOC_LANE = [
    {
      type: "choice" as const,
      label: "Screening impression",
      required: true,
      options: ["Want to meet", "Unsure", "Decline"],
    },
    {
      type: "multi" as const,
      label: "Points to check",
      required: false,
      options: ["Depth of experience", "Goals", "Conditions"],
    },
    { type: "text" as const, label: "Free text", required: false },
  ];

  it("snapshots label + type + answer by index on the DOC lane for a manual request: overflow drops, missing is unanswered (no entry), evaluated_at stamps", async () => {
    const { evaluator, candidateA, candidateB, job, request } = await seedFixture();
    await seedForm(job.id, {
      doc: TYPED_DOC_LANE,
      // An interview lane that must NOT be read for a manual request.
      interview: [{ type: "text", label: "Interview criterion", required: true }],
    });

    const overflow = await saveEvaluationRequestItemAnswers(t.db, context(), {
      requestId: request.id,
      personId: candidateA.id,
      actorPersonId: evaluator.id,
      grade: "A",
      aspectAnswers: [
        { type: "choice", answer: "Want to meet" },
        { type: "multi", answer: ["Depth of experience", "Conditions"] },
        { type: "text", answer: "Extensive SRE experience" },
        // A fourth answer nobody asked for — dropped.
        { type: "text", answer: "Unasked" },
      ],
      note: "Screening alone is enough.",
    });
    expect(
      overflow.items.find((item) => item.personId === candidateA.id)?.evaluation,
    ).toMatchObject({
      grade: "A",
      aspectAnswers: [
        { aspect: "Screening impression", type: "choice", answer: "Want to meet" },
        { aspect: "Points to check", type: "multi", answer: ["Depth of experience", "Conditions"] },
        { aspect: "Free text", type: "text", answer: "Extensive SRE experience" },
      ],
      note: "Screening alone is enough.",
    });

    // Missing/null answers on non-required aspects save NO entry at all.
    const partial = await saveEvaluationRequestItemAnswers(t.db, context(), {
      requestId: request.id,
      personId: candidateB.id,
      actorPersonId: evaluator.id,
      grade: null,
      aspectAnswers: [{ type: "choice", answer: "Unsure" }, null],
      note: "",
    });
    expect(partial.items.find((item) => item.personId === candidateB.id)?.evaluation).toMatchObject(
      {
        grade: null,
        aspectAnswers: [{ aspect: "Screening impression", type: "choice", answer: "Unsure" }],
        note: "",
      },
    );
    // Both writes went through the single writer: the rows say the same.
    const rows = await t.db.select().from(evaluationRequestItems);
    expect(rows.map((row) => row.aspectAnswers.length).sort()).toEqual([1, 3]);
  });

  it("an interview-origin request reads the INTERVIEW lane (the origin derives the stage)", async () => {
    const { evaluator, candidateA, job } = await seedFixture();
    await seedForm(job.id, {
      doc: TYPED_DOC_LANE,
      interview: [{ type: "text", label: "Technical strength", required: false }],
    });
    const interviewRequest = first(
      await t.db
        .insert(evaluationRequests)
        .values({
          organizationId,
          jobId: job.id,
          requesterPersonId: null,
          evaluatorPersonId: evaluator.id,
          origin: "interview",
        })
        .returning(),
    );
    await t.db.insert(evaluationRequestItems).values({
      organizationId,
      requestId: interviewRequest.id,
      personId: candidateA.id,
    });
    const saved = await saveEvaluationRequestItemAnswers(t.db, context(), {
      requestId: interviewRequest.id,
      personId: candidateA.id,
      actorPersonId: evaluator.id,
      grade: "S",
      aspectAnswers: [{ type: "text", answer: "Clear design rationale" }],
      note: "",
    });
    expect(
      saved.items.find((item) => item.personId === candidateA.id)?.evaluation?.aspectAnswers,
    ).toEqual([{ aspect: "Technical strength", type: "text", answer: "Clear design rationale" }]);
  });

  it("refuses a type mismatch, an unknown option, and a required blank — each with ZERO writes; filling them saves", async () => {
    const { evaluator, candidateA, job, request } = await seedFixture();
    await seedForm(job.id, { doc: TYPED_DOC_LANE });
    const attempt = (
      aspectAnswers: Parameters<typeof saveEvaluationRequestItemAnswers>[2]["aspectAnswers"],
    ) =>
      saveEvaluationRequestItemAnswers(t.db, context(), {
        requestId: request.id,
        personId: candidateA.id,
        actorPersonId: evaluator.id,
        grade: "A",
        aspectAnswers,
        note: "",
      });

    // (b) The answer's type must match the aspect it is indexed to.
    await expectRefusal(
      attempt([{ type: "text", answer: "Want to meet" }]),
      "aspect_type_mismatch",
    );
    await expectRefusal(
      attempt([
        { type: "choice", answer: "Want to meet" },
        { type: "choice", answer: "Depth of experience" },
      ]),
      "aspect_type_mismatch",
    );
    // (c) choice and multi answers must name the definition's own options.
    await expectRefusal(
      attempt([{ type: "choice", answer: "Very keen to meet" }]),
      "option_unknown",
    );
    await expectRefusal(
      attempt([
        { type: "choice", answer: "Want to meet" },
        { type: "multi", answer: ["Depth of experience", "Annual salary"] },
      ]),
      "option_unknown",
    );
    // (d) A required aspect left blank refuses and NAMES the blank indices.
    const requiredError = await attempt([null, { type: "multi", answer: ["Goals"] }]).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(requiredError).toBeInstanceOf(EvaluationRequestRefusedError);
    expect((requiredError as EvaluationRequestRefusedError).reason).toBe("required_unanswered");
    expect((requiredError as EvaluationRequestRefusedError).missingIndices).toEqual([0]);

    // Every refusal above wrote NOTHING.
    const rows = await t.db.select().from(evaluationRequestItems);
    expect(rows.every((row) => row.evaluatedAt === null && row.aspectAnswers.length === 0)).toBe(
      true,
    );

    // Filling the required aspect saves and stamps.
    const saved = await attempt([{ type: "choice", answer: "Want to meet" }]);
    const item = saved.items.find((entry) => entry.personId === candidateA.id);
    expect(item?.evaluated).toBe(true);
    expect(item?.evaluation?.aspectAnswers).toEqual([
      { aspect: "Screening impression", type: "choice", answer: "Want to meet" },
    ]);
  });

  it("a job with no form saves no aspects even when answers arrive", async () => {
    const { evaluator, candidateA, request } = await seedFixture();
    const saved = await saveEvaluationRequestItemAnswers(t.db, context(), {
      requestId: request.id,
      personId: candidateA.id,
      actorPersonId: evaluator.id,
      grade: "S",
      aspectAnswers: [
        { type: "text", answer: "Answer" },
        { type: "text", answer: "Answer 2" },
      ],
      note: "",
    });
    const item = saved.items.find((entry) => entry.personId === candidateA.id);
    expect(item?.evaluated).toBe(true);
    expect(item?.evaluation?.aspectAnswers).toEqual([]);
  });

  it("a request the actor cannot see — cross-organization or an unrelated member — refuses request_not_found before the form is read, zero writes", async () => {
    const { evaluator, candidateA, job, request } = await seedFixture();
    await seedForm(job.id, { doc: TYPED_DOC_LANE });
    const otherOrganizationId = first(
      await t.db.insert(organizations).values({ name: "organization B" }).returning(),
    ).id;
    const unrelated = await seedMember("Unrelated");
    await expectRefusal(
      saveEvaluationRequestItemAnswers(
        t.db,
        { organizationId: otherOrganizationId },
        {
          requestId: request.id,
          personId: candidateA.id,
          actorPersonId: evaluator.id,
          grade: "A",
          aspectAnswers: [{ type: "choice", answer: "Want to meet" }],
          note: "",
        },
      ),
      "request_not_found",
    );
    await expectRefusal(
      saveEvaluationRequestItemAnswers(t.db, context(), {
        requestId: request.id,
        personId: candidateA.id,
        actorPersonId: unrelated.id,
        grade: "A",
        aspectAnswers: [{ type: "choice", answer: "Want to meet" }],
        note: "",
      }),
      "request_not_found",
    );
    const rows = await t.db.select().from(evaluationRequestItems);
    expect(rows.every((row) => row.evaluatedAt === null)).toBe(true);
  });
});

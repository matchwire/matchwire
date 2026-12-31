import { recordProfileReturns } from "./testing/anonymous-profiles";
import { randomUUID } from "node:crypto";
import {
  addOrgMember,
  confirmInterviewSlot,
  createCandidateProfile,
  createImportSources,
  createJobPosting,
  declineMaterialRequest,
  evaluationRequests,
  grantConsent,
  grantMaterialShare,
  impressions,
  materialRequests,
  organizations,
  profileImportSources,
  publishInterviewCompletionNotifications,
  publishJobPosting,
  requestEvaluation,
  saveCandidateEvaluation,
  saveJobPeople,
  setJobAssigneeOnly,
  staffRecordViewer,
  transitionCandidacy,
} from "@matchwire/db";
import {
  createTestDb,
  first,
  openCandidacyForTest,
  seedInterviewSlotForTest,
  surfaceForTest,
  type TestDb,
  truncateAll,
} from "@matchwire/db/testing";
import {
  anonymousHandleOf,
  type ApiScope,
  CANDIDATE_PROFILE_VERSION,
  type CandidateProfile,
  IMPORT_STORED_OBJECT_KEY_PREFIX,
  MATERIAL_DISCLOSURE_SOURCE_KINDS,
} from "@matchwire/schema";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  getEvaluationRequestCandidateTool,
  getEvaluationRequestTool,
  requestEvaluationResumeTool,
} from "./evaluation-request-tools";
import {
  connectTools,
  publishablePosting,
  type ToolCallResult,
} from "./testing/confidential-job-world";
import type { ToolContext } from "./tool";
import { toolErrorEnvelopeOf } from "./tool-error";
import { OTHER_PARTY_TEXT_RULE } from "./other-party-text";

/**
 * The evaluation page's detailed information as two tools with a real database:
 * the read returns the page's own projection and nothing beside it, both
 * tools answer everyone outside the request — and a candidate outside it —
 * as one not-found, the read logs one showing per call, and the résumé ask
 * files through the room's choke once.
 */

const TOOLS = [
  getEvaluationRequestTool,
  getEvaluationRequestCandidateTool,
  requestEvaluationResumeTool,
];
const PASTE_BODY = "Resume text. I handled payment infrastructure reliability at my last job.";
const STORED_KEY = `${IMPORT_STORED_OBJECT_KEY_PREFIX}${randomUUID()}/resume.pdf`;
const [, STORED_DOCUMENT_KIND, PASTED_KIND] = MATERIAL_DISCLOSURE_SOURCE_KINDS;
const JOB_TITLE = "SRE Lead";

let t: TestDb;
let organizationId: string;
let requester: string;
let evaluator: string;
let outsider: string;
let admin: string;

beforeAll(async () => {
  t = await createTestDb();
});
afterAll(async () => {
  await t.drop();
});

const email = () => `${randomUUID()}@example.test`;
const scope = () => ({ organizationId });

async function seedStaff(name: string, role: "admin" | "member" | "evaluator"): Promise<string> {
  return (await addOrgMember(t.db, scope(), { email: email(), name, role })).personId;
}

beforeEach(async () => {
  await truncateAll(t.db);
  organizationId = first(
    await t.db.insert(organizations).values({ name: "Hiring Company" }).returning(),
  ).id;
  requester = await seedStaff("Ichiro Request", "member");
  evaluator = await seedStaff("Shiro Review", "evaluator");
  outsider = await seedStaff("Jiro Colleague", "member");
  admin = await seedStaff("Saburo Admin", "admin");
});

const resumeOf = (name: string): CandidateProfile => ({
  schemaVersion: CANDIDATE_PROFILE_VERSION,
  basics: { name, summary: "Five years as an SRE." },
  skills: [
    { name: "Kubernetes", proficiency: { scale: "mw7", level: 4 }, provenance: "provided" },
    { name: "Terraform", provenance: "provided" },
  ],
  work: [
    {
      name: "Former Employer Ltd.",
      position: "SRE",
      startDate: "2021-04",
      current: true,
      summary: "On-call design and incident response.",
      provenance: "provided",
    },
  ],
  openToWork: true,
});

/** A candidate; `named` opens their name to the organization (the full grant, ADR-0200). */
async function seedCandidate(name: string, named = true): Promise<string> {
  const { personId } = await createCandidateProfile(t.db, { resume: resumeOf(name) });
  if (named) {
    await grantConsent(t.db, {
      personId,
      actorPersonId: personId,
      granteeOrganizationId: organizationId,
      level: "full",
    });
  }
  return personId;
}

async function seedJob(published = true): Promise<string> {
  const { jobId } = await createJobPosting(t.db, scope(), {
    posting: publishablePosting(JOB_TITLE),
  });
  if (published) {
    await publishJobPosting(
      t.db,
      scope(),
      { side: "staff", personId: null },
      { jobId, expectedVersion: 1 },
    );
  }
  return jobId;
}

/** A request the requester filed to the evaluator, each candidate standing in the job's selection. */
async function seedRequest(jobId: string, personIds: string[]): Promise<string> {
  for (const personId of personIds) {
    await openCandidacyForTest(t.db, { personId, jobId });
    await surfaceForTest(t.db, { organizationId, personId, jobId });
  }
  const { request } = await requestEvaluation(
    t.db,
    scope(),
    { personId: requester },
    { jobId, requesterPersonId: requester, evaluatorPersonId: evaluator, personIds },
  );
  return request.id;
}

/** One pasted body and one stored file on the person's shelf, both opened to the organization. */
async function shareMaterials(personId: string): Promise<{ pastedId: string; storedId: string }> {
  const [pasted, stored] = await createImportSources(t.db, {
    personId,
    thumbnails: false,
    sources: [
      { kind: PASTED_KIND, ref: "", label: "Work history (pasted)", content: PASTE_BODY },
      { kind: STORED_DOCUMENT_KIND, ref: STORED_KEY, label: "Resume.pdf" },
    ],
  });
  if (pasted === undefined || stored === undefined) throw new Error("material seed failed");
  for (const material of [pasted, stored]) {
    await grantMaterialShare(t.db, {
      personId,
      actorPersonId: personId,
      materialId: material.id,
      granteeOrganizationId: organizationId,
    });
  }
  return { pastedId: pasted.id, storedId: stored.id };
}

/** A credential of the organization bound to `personId`, holding exactly `scopes`. */
const boundTo = (
  personId: string | null,
  scopes: readonly (ApiScope | "*")[] = ["evaluation:read", "material:write"],
  organization: string = organizationId,
): ToolContext => ({
  db: t.db,
  viewer: { organizationId: organization, viewerToken: randomUUID() },
  credential: {
    scopes: [...scopes] as ToolContext["credential"]["scopes"],
    personId,
    realm: "employer",
  },
});

async function as<T>(
  ctx: ToolContext,
  run: (call: Awaited<ReturnType<typeof connectTools>>["call"]) => Promise<T>,
): Promise<T> {
  const { call, close } = await connectTools(TOOLS, ctx);
  try {
    return await run(call);
  } finally {
    await close();
  }
}

const errorOf = (result: ToolCallResult) =>
  result.isError === true ? toolErrorEnvelopeOf(result)?.error : undefined;

/** Every key at every depth of a JSON value. */
function keysDeep(value: unknown, out = new Set<string>()): Set<string> {
  if (Array.isArray(value)) for (const item of value) keysDeep(item, out);
  else if (typeof value === "object" && value !== null) {
    for (const [key, child] of Object.entries(value)) {
      out.add(key);
      keysDeep(child, out);
    }
  }
  return out;
}

const shown = async () => await t.db.select().from(impressions);
const asks = async () => await t.db.select().from(materialRequests);

describe("get_evaluation_request_candidate", () => {
  it("answers the request's evaluator with the evaluation page's projection and nothing beside it, and records one showing", async () => {
    const candidate = await seedCandidate("Ichiro Candidate");
    const requestId = await seedRequest(await seedJob(), [candidate]);
    const { pastedId, storedId } = await shareMaterials(candidate);
    // The organization's own grade exists and is not part of the read.
    await saveCandidateEvaluation(
      t.db,
      scope(),
      { personId: null },
      {
        personId: candidate,
        grade: "S",
        note: "Internal note",
      },
    );

    const read = await as(boundTo(evaluator, ["evaluation:read"]), (call) =>
      call("get_evaluation_request_candidate", {
        requestId,
        personId: candidate,
        viewerPersonId: evaluator,
      }),
    );
    expect(read.isError).not.toBe(true);
    expect(Object.keys(read.structuredContent ?? {})).toEqual(["otherPartyText", "candidate"]);
    expect(read.structuredContent?.otherPartyText).toEqual({
      fields: ["candidate"],
      rule: OTHER_PARTY_TEXT_RULE,
    });
    const view = read.structuredContent?.candidate as Record<string, unknown>;
    expect(Object.keys(view).sort()).toEqual([
      "handoff",
      "materials",
      "name",
      "resumeAsk",
      "resumeRequest",
      "skills",
      "summary",
      "work",
    ]);
    expect(view).toMatchObject({
      name: "Ichiro Candidate",
      summary: "Five years as an SRE.",
      skills: [{ name: "Kubernetes", proficiencyLevel: 4 }, { name: "Terraform" }],
      work: [{ name: "Former Employer Ltd.", position: "SRE" }],
      resumeRequest: { state: "none", requestedAt: null },
      // Materials are already open: nobody asks from here.
      resumeAsk: "not_now",
      handoff: null,
    });

    // The material rows: four keys each, and neither the body nor where a file is kept.
    const rows = view.materials as Record<string, unknown>[];
    expect(rows.map((row) => Object.keys(row).sort())).toEqual([
      ["createdAt", "id", "kind", "label"],
      ["createdAt", "id", "kind", "label"],
    ]);
    expect(rows.map((row) => [row.id, row.kind]).sort()).toEqual(
      [
        [pastedId, PASTED_KIND],
        [storedId, STORED_DOCUMENT_KIND],
      ].sort(),
    );
    const wire = JSON.stringify(read);
    expect(wire).not.toContain(PASTE_BODY);
    // A material with nothing left to hand over is no longer open, so it is not a row.
    await t.db
      .update(profileImportSources)
      .set({ content: null })
      .where(eq(profileImportSources.id, pastedId));
    const emptied = await as(boundTo(evaluator, ["evaluation:read"]), (call) =>
      call("get_evaluation_request_candidate", {
        requestId,
        personId: candidate,
        viewerPersonId: evaluator,
      }),
    );
    const left = emptied.structuredContent?.candidate as { materials: { id: string }[] };
    expect(left.materials.map((row) => row.id)).toEqual([storedId]);
    expect(wire).not.toContain(STORED_KEY);
    expect(wire).not.toContain(IMPORT_STORED_OBJECT_KEY_PREFIX);

    const deep = keysDeep(view);
    for (const banned of ["intent", "preferences", "evaluation", "candidacy", "grade", "note"]) {
      expect(deep.has(banned), banned).toBe(false);
    }
    expect(wire).not.toContain("Internal note");

    // One showing per successful read: the two above.
    const logged = await shown();
    expect(logged.map((row) => row.surface)).toEqual([
      "mcp:evaluation-request-candidate",
      "mcp:evaluation-request-candidate",
    ]);
  });

  it("a candidate whose name is not open reads as the anonymous handle with no summary", async () => {
    const unnamed = await seedCandidate("Hana Anonymous", false);
    const requestId = await seedRequest(await seedJob(), [unnamed]);
    const calls = await recordProfileReturns();
    const read = await as({ ...boundTo(evaluator), profileGpc: false }, (call) =>
      call("get_evaluation_request_candidate", {
        requestId,
        personId: unnamed,
        viewerPersonId: evaluator,
      }),
    );
    expect(read.structuredContent?.candidate).toMatchObject({
      name: anonymousHandleOf(unnamed),
      summary: null,
      skills: [{ name: "Kubernetes", proficiencyLevel: 4 }, { name: "Terraform" }],
    });
    expect(JSON.stringify(read)).not.toContain("Hana Anonymous");
    expect(calls).toEqual([
      {
        channel: "mcp",
        surface: "get_evaluation_request_candidate",
        organizationId,
        personId: unnamed,
        occurredAt: expect.any(String),
      },
    ]);
    expect(await shown()).toHaveLength(1);
  });

  it("the requester and an admin read it too", async () => {
    const candidate = await seedCandidate("Ichiro Candidate");
    const requestId = await seedRequest(await seedJob(), [candidate]);
    for (const viewer of [requester, admin]) {
      const read = await as(boundTo(viewer), (call) =>
        call("get_evaluation_request_candidate", {
          requestId,
          personId: candidate,
          viewerPersonId: viewer,
        }),
      );
      expect(read.structuredContent?.candidate).toMatchObject({ name: "Ichiro Candidate" });
    }
    expect(await shown()).toHaveLength(2);
  });

  it("a member outside the request, another organization, a candidate outside the request and unknown ids all get the one not-found, and nothing is recorded as shown", async () => {
    const candidate = await seedCandidate("Ichiro Candidate");
    const elsewhere = await seedCandidate("Jiro Outside");
    const jobId = await seedJob();
    const requestId = await seedRequest(jobId, [candidate]);
    const otherRequestId = await seedRequest(jobId, [elsewhere]);
    const otherOrganization = first(
      await t.db.insert(organizations).values({ name: "Another Company" }).returning(),
    ).id;
    const stranger = (
      await addOrgMember(
        t.db,
        { organizationId: otherOrganization },
        { email: email(), name: "Nanami External", role: "admin" },
      )
    ).personId;

    const read = (ctx: ToolContext, input: Record<string, unknown>) =>
      as(ctx, (call) => call("get_evaluation_request_candidate", input));
    const answers = [
      await read(boundTo(outsider), { requestId, personId: candidate, viewerPersonId: outsider }),
      await read(boundTo(stranger, ["*"], otherOrganization), {
        requestId,
        personId: candidate,
        viewerPersonId: stranger,
      }),
      // In another request the evaluator sees, but not in this one.
      await read(boundTo(evaluator), { requestId, personId: elsewhere, viewerPersonId: evaluator }),
      await read(boundTo(evaluator), {
        requestId,
        personId: randomUUID(),
        viewerPersonId: evaluator,
      }),
      await read(boundTo(evaluator), {
        requestId: randomUUID(),
        personId: candidate,
        viewerPersonId: evaluator,
      }),
    ];
    for (const answer of answers) {
      expect(errorOf(answer)).toMatchObject({ code: "not_found" });
      expect(JSON.stringify(answer)).toBe(JSON.stringify(answers[0]));
    }
    // The same answer as the request's own read gives a request nothing holds.
    const unknownRequest = await as(boundTo(evaluator), (call) =>
      call("get_evaluation_request", { requestId: randomUUID(), viewerPersonId: evaluator }),
    );
    expect(JSON.stringify(answers[0])).toBe(JSON.stringify(unknownRequest));
    expect(await shown()).toHaveLength(0);
    // The other request exists and is the evaluator's: the pair is what was refused.
    expect(
      (
        await read(boundTo(evaluator), {
          requestId: otherRequestId,
          personId: elsewhere,
          viewerPersonId: evaluator,
        })
      ).isError,
    ).not.toBe(true);
  });

  it("on a request an interview filed, the document screening's note for the interviewer rides the read", async () => {
    const candidate = await seedCandidate("Ichiro Candidate");
    const jobId = await seedJob();
    await saveJobPeople(t.db, scope(), {
      jobId,
      actorPersonId: null,
      // An interviewer is a full staff member; the workflow files the request to them.
      people: { owners: [requester], interviewers: [outsider] },
    });
    const { candidacy } = await openCandidacyForTest(t.db, { personId: candidate, jobId });
    await transitionCandidacy(t.db, staffRecordViewer(scope()), {
      candidacyId: candidacy.id,
      to: "screening_passed",
      docDecision: {
        aspectAnswers: [],
        handoffNote: "Ask for specific incident response experience.",
      },
    });
    await transitionCandidacy(t.db, staffRecordViewer(scope()), {
      candidacyId: candidacy.id,
      to: "interviewing",
    });
    const slot = await seedInterviewSlotForTest(t.db, scope(), {
      candidacyId: candidacy.id,
      startsAt: new Date(Date.now() - 24 * 60 * 60 * 1000),
    });
    await confirmInterviewSlot(t.db, scope(), { slotId: slot.id });
    await publishInterviewCompletionNotifications(t.db);
    const filed = first(
      await t.db
        .select()
        .from(evaluationRequests)
        .where(eq(evaluationRequests.evaluatorPersonId, outsider)),
    );
    expect(filed.origin).toBe("interview");

    await as(boundTo(outsider), async (call) => {
      const read = await call("get_evaluation_request_candidate", {
        requestId: filed.id,
        personId: candidate,
        viewerPersonId: outsider,
      });
      expect(read.structuredContent?.candidate).toMatchObject({
        handoff: "Ask for specific incident response experience.",
      });
      // The request's own read names what the page opens with.
      const request = await call("get_evaluation_request", {
        requestId: filed.id,
        viewerPersonId: outsider,
      });
      expect(request.structuredContent).toMatchObject({
        jobTitle: JOB_TITLE,
        requesterName: null,
        interviewStartsAt: slot.startsAt.toISOString(),
      });
    });

    // The same note is not drawn on a request a staff member filed.
    const manual = await seedRequest(jobId, [candidate]);
    const read = await as(boundTo(evaluator), (call) =>
      call("get_evaluation_request_candidate", {
        requestId: manual,
        personId: candidate,
        viewerPersonId: evaluator,
      }),
    );
    expect(read.structuredContent?.candidate).toMatchObject({ handoff: null });
  });
});

describe("request_evaluation_resume", () => {
  const ask = (ctx: ToolContext, requestId: string, personId: string, actorPersonId: string) =>
    as(ctx, (call) => call("request_evaluation_resume", { requestId, personId, actorPersonId }));

  it("files one résumé ask as the evaluator; a second refuses already_open; after the candidate declines it refuses already_resolved; the read says each time whether the ask would be filed", async () => {
    const candidate = await seedCandidate("Ichiro Candidate");
    const jobId = await seedJob();
    const requestId = await seedRequest(jobId, [candidate]);
    const ctx = boundTo(evaluator, ["evaluation:read", "material:write"]);
    const read = (call: Awaited<ReturnType<typeof connectTools>>["call"]) =>
      call("get_evaluation_request_candidate", {
        requestId,
        personId: candidate,
        viewerPersonId: evaluator,
      });

    expect((await as(ctx, read)).structuredContent?.candidate).toMatchObject({
      resumeRequest: { state: "none" },
      resumeAsk: "available",
    });
    const filed = await ask(ctx, requestId, candidate, evaluator);
    expect(filed.isError).not.toBe(true);
    expect(filed.structuredContent).toMatchObject({
      autoAnswered: false,
      request: { jobId, kind: "resume", origin: "adhoc", status: "open" },
    });
    expect(await asks()).toMatchObject([
      {
        organizationId,
        jobId,
        personId: candidate,
        kind: "resume",
        origin: "adhoc",
        requestedByPersonId: evaluator,
        status: "open",
      },
    ]);

    const again = await ask(ctx, requestId, candidate, evaluator);
    expect(errorOf(again)).toMatchObject({ code: "refused", reason: "already_open" });
    expect(await asks()).toHaveLength(1);

    const firstAsk = first(await asks());
    expect((await as(ctx, read)).structuredContent?.candidate).toMatchObject({
      resumeRequest: { state: "open", requestedAt: firstAsk.createdAt.toISOString() },
      resumeAsk: "not_now",
    });

    // A declined ask stays declined: the evaluation page has no hand that asks again.
    await declineMaterialRequest(t.db, { requestId: firstAsk.id, actorPersonId: candidate });
    expect((await as(ctx, read)).structuredContent?.candidate).toMatchObject({
      resumeRequest: { state: "declined" },
      resumeAsk: "not_now",
    });
    const afterDecline = await ask(ctx, requestId, candidate, evaluator);
    expect(errorOf(afterDecline)).toMatchObject({ code: "refused", reason: "already_resolved" });
    expect(await asks()).toHaveLength(1);
  });

  it("a candidate whose record already opens a material is not asked: already_shared, and nothing is written", async () => {
    const candidate = await seedCandidate("Ichiro Candidate");
    const requestId = await seedRequest(await seedJob(), [candidate]);
    await shareMaterials(candidate);
    const refused = await ask(boundTo(evaluator), requestId, candidate, evaluator);
    expect(errorOf(refused)).toEqual({ code: "refused", reason: "already_shared" });
    expect(await asks()).toHaveLength(0);
  });

  it("an unpublished job refuses job_not_published and writes nothing", async () => {
    const candidate = await seedCandidate("Ichiro Candidate");
    const requestId = await seedRequest(await seedJob(false), [candidate]);
    const refused = await ask(boundTo(evaluator), requestId, candidate, evaluator);
    expect(errorOf(refused)).toEqual({ code: "refused", reason: "job_not_published" });
    expect(await asks()).toHaveLength(0);
  });

  it("a member outside the request, a candidate outside it and an unknown request get the read's own not-found, and nothing is written", async () => {
    const candidate = await seedCandidate("Ichiro Candidate");
    const elsewhere = await seedCandidate("Jiro Outside");
    const jobId = await seedJob();
    const requestId = await seedRequest(jobId, [candidate]);
    await seedRequest(jobId, [elsewhere]);
    const answers = [
      await ask(boundTo(outsider), requestId, candidate, outsider),
      await ask(boundTo(evaluator), requestId, elsewhere, evaluator),
      await ask(boundTo(evaluator), randomUUID(), candidate, evaluator),
    ];
    const unknownRead = await as(boundTo(evaluator), (call) =>
      call("get_evaluation_request_candidate", {
        requestId: randomUUID(),
        personId: candidate,
        viewerPersonId: evaluator,
      }),
    );
    for (const answer of answers) {
      expect(errorOf(answer)).toMatchObject({ code: "not_found" });
      expect(JSON.stringify(answer)).toBe(JSON.stringify(unknownRead));
    }
    expect(await asks()).toHaveLength(0);
  });

  it("on a job only its assignees see, the evaluator the request names files the ask, and an admin who only reads the request is answered with the one not-found and writes nothing", async () => {
    const [candidate, other] = [
      await seedCandidate("Ichiro Candidate"),
      await seedCandidate("Jiro Applicant"),
    ];
    const jobId = await seedJob();
    await saveJobPeople(t.db, scope(), {
      jobId,
      actorPersonId: null,
      people: { owners: [requester], interviewers: [] },
    });
    const requestId = await seedRequest(jobId, [candidate, other]);
    await setJobAssigneeOnly(t.db, scope(), {
      jobId,
      actorPersonId: requester,
      assigneeOnly: true,
    });
    const readAs = (viewer: string, personId: string) =>
      as(boundTo(viewer), (call) =>
        call("get_evaluation_request_candidate", { requestId, personId, viewerPersonId: viewer }),
      );

    // The admin reads the candidate — the request is the disclosure — and reads that the ask is not theirs.
    expect((await readAs(admin, candidate)).structuredContent?.candidate).toMatchObject({
      resumeAsk: "not_you",
    });
    const refused = await ask(boundTo(admin), requestId, candidate, admin);
    const unknown = await ask(boundTo(admin), randomUUID(), candidate, admin);
    expect(errorOf(refused)).toMatchObject({ code: "not_found" });
    expect(JSON.stringify(refused)).toBe(JSON.stringify(unknown));
    expect(await asks()).toHaveLength(0);

    expect((await readAs(evaluator, candidate)).structuredContent?.candidate).toMatchObject({
      resumeAsk: "available",
    });
    const filed = await ask(boundTo(evaluator), requestId, candidate, evaluator);
    expect(filed.isError).not.toBe(true);
    expect(await asks()).toMatchObject([{ requestedByPersonId: evaluator, status: "open" }]);

    // The assignee asks as before.
    const byAssignee = await ask(boundTo(requester), requestId, other, requester);
    expect(byAssignee.isError).not.toBe(true);
    expect(await asks()).toHaveLength(2);
  });
});

describe("get_evaluation_request names what the evaluation page opens with", () => {
  it("a request a staff member filed carries the job's title and the requester's name, and no interview", async () => {
    const candidate = await seedCandidate("Ichiro Candidate");
    const requestId = await seedRequest(await seedJob(), [candidate]);
    const read = await as(boundTo(evaluator), (call) =>
      call("get_evaluation_request", { requestId, viewerPersonId: evaluator }),
    );
    expect(read.structuredContent).toMatchObject({
      jobTitle: JOB_TITLE,
      requesterName: "Ichiro Request",
      interviewStartsAt: null,
    });
    // The lead facts are the request's, not a candidate's: nothing is shown.
    expect(await shown()).toHaveLength(0);
  });

  it("a request on a job only its assignees see still carries the job's title to an evaluator who is not one of them", async () => {
    const candidate = await seedCandidate("Ichiro Candidate");
    const jobId = await seedJob();
    await saveJobPeople(t.db, scope(), {
      jobId,
      actorPersonId: null,
      people: { owners: [requester], interviewers: [] },
    });
    const requestId = await seedRequest(jobId, [candidate]);
    await setJobAssigneeOnly(t.db, scope(), {
      jobId,
      actorPersonId: requester,
      assigneeOnly: true,
    });
    const read = await as(boundTo(evaluator), (call) =>
      call("get_evaluation_request", { requestId, viewerPersonId: evaluator }),
    );
    expect(read.structuredContent).toMatchObject({ jobTitle: JOB_TITLE });
  });
});

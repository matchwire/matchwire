import { randomUUID } from "node:crypto";
import {
  addEvaluationAspect,
  agreements,
  candidacies,
  closeDb,
  createStaffInvitation,
  evaluationRequestItems,
  evaluationRequests,
  getDb,
  getEvaluationRequest,
  grantConsent,
  jobs,
  moveEvaluationAspect,
  organizations,
  persons,
  removeEvaluationAspect,
  requestEvaluation,
  requisitions,
  saveJobPeople,
  setJobAssigneeOnly,
  staffRecordViewer,
  transitionCandidacy,
  withdrawConsent,
} from "@matchwire/db";
import {
  createTestDb,
  first,
  type TestDb,
  truncateAll,
  surfaceForTest,
} from "@matchwire/db/testing";
import {
  EVALUATION_COMMENT_MAX_LENGTH,
  CANDIDATE_PROFILE_VERSION,
  JOB_POSTING_VERSION,
} from "@matchwire/schema";
import { eq } from "drizzle-orm";
import { RouterContextProvider } from "react-router";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { acceptInvitation, signInStaff } from "../auth/staff-actions.server";
import { loadEvaluation } from "../evaluations.server";
import { i18nextMiddleware } from "../i18n/i18next.server";
import { action, loader } from "./evaluation-request-detail";

let t: TestDb;
let previousUrl: string | undefined;
let organizationId: string;
let inviterId: string;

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
    await t.db
      .insert(organizations)
      .values({ name: "Hiring Company", requireStaffTwoFactor: false })
      .returning(),
  ).id;
  inviterId = first(
    await t.db
      .insert(persons)
      .values({
        name: "Inviter",
        email: `inviter-${randomUUID()}@example.com`,
        resume: { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name: "Inviter" } },
      })
      .returning(),
  ).id;
});
afterEach(() => {
  vi.unstubAllEnvs();
});

function cookieOf(headers: Headers): string {
  return headers
    .getSetCookie()
    .map((line) => line.split(";")[0])
    .join("; ");
}

/** Invite + accept + sign in one staff member; returns cookie + personId. */
async function staffSession(
  role: "member" | "evaluator" = "member",
): Promise<{ cookie: string; personId: string }> {
  const email = `staff-${randomUUID()}@example.com`;
  const password = "staff password 123";
  const created = await createStaffInvitation(
    getDb(),
    { organizationId },
    { email, role, invitedByPersonId: inviterId },
  );
  const accepted = await acceptInvitation(new Request("http://localhost/org/invite"), {
    token: created.token,
    name: "Staff Member",
    password,
  });
  if (!accepted.ok) throw new Error("invitation acceptance failed");
  const signedIn = await signInStaff(new Request("http://localhost/org/signin"), {
    email,
    password,
  });
  if (!signedIn.ok) throw new Error("staff sign-in failed");
  const [person] = await t.db.select().from(persons).where(eq(persons.email, email));
  if (person === undefined) throw new Error("staff person missing");
  return { cookie: cookieOf(signedIn.headers), personId: person.id };
}

async function seedPerson(name: string) {
  return first(
    await t.db
      .insert(persons)
      .values({ name, resume: { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name } } })
      .returning(),
  );
}

/** One open request from `requesterId` to `evaluatorId` over the given candidates; returns request + job. */
async function seedRequest(requesterId: string, evaluatorId: string, personIds: string[]) {
  const job = first(
    await t.db
      .insert(jobs)
      .values({
        organizationId,
        title: "SRE Lead",
        posting: {
          schemaVersion: JOB_POSTING_VERSION,
          title: "SRE Lead",
          description: "Reliability design.",
          hiringOrganization: { name: "Hiring Company" },
        },
      })
      .returning(),
  );
  // The organization met every candidate on the request's job.
  for (const personId of personIds) {
    await surfaceForTest(t.db, { organizationId, personId, jobId: job.id });
  }
  const { request } = await requestEvaluation(
    getDb(),
    { organizationId },
    { personId: null },
    { jobId: job.id, requesterPersonId: requesterId, evaluatorPersonId: evaluatorId, personIds },
  );
  return { requestId: request.id, jobId: job.id };
}

async function runAction(
  cookie: string | null,
  requestId: string,
  fields: Record<string, string>,
): Promise<unknown> {
  const form = new FormData();
  for (const [key, value] of Object.entries(fields)) form.set(key, value);
  const request = new Request(`http://localhost/evaluation-requests/${requestId}`, {
    method: "POST",
    body: form,
    headers: { ...(cookie === null ? {} : { cookie }), "accept-language": "en" },
  });
  const context = new RouterContextProvider();
  const params = { requestId };
  let result: unknown;
  await i18nextMiddleware({ request, context, params } as never, async () => {
    result = await action({
      request,
      context,
      params,
    } as unknown as Parameters<typeof action>[0]);
    return new Response(null);
  });
  return result;
}

async function runLoader(cookie: string, requestId: string): Promise<unknown> {
  const request = new Request(`http://localhost/evaluation-requests/${requestId}`, {
    headers: { cookie, "accept-language": "en" },
  });
  const context = new RouterContextProvider();
  const params = { requestId };
  let result: unknown;
  await i18nextMiddleware({ request, context, params } as never, async () => {
    result = await loader({ request, params, context } as unknown as Parameters<typeof loader>[0]);
    return new Response(null);
  });
  return result;
}

const statusOf = (result: unknown): number | undefined =>
  (result as { init?: { status?: number } }).init?.status;
const dataOf = (result: unknown): unknown => (result as { data?: unknown }).data;
const thrownBy = async (run: () => Promise<unknown>): Promise<unknown> =>
  run().then(
    () => undefined,
    (e: unknown) => e,
  );

describe("saving detailed evaluations", () => {
  it("saves panel grades, criteria and comments as JSON success without changing organization ratings and redirects standalone saves to saved=1", async () => {
    const { cookie, personId } = await staffSession();
    const memberA = await seedPerson("Candidate A");
    const memberB = await seedPerson("Candidate B");
    const { requestId, jobId } = await seedRequest(personId, personId, [memberA.id, memberB.id]);
    await addEvaluationAspect(
      getDb(),
      { organizationId },
      { personId },
      // The lane derivation: a manual request reads the DOC lane.
      {
        jobId,
        stage: "doc",
        aspect: { type: "text", label: "Field work and incident response", required: false },
      },
    );

    const loaded = (await runLoader(cookie, requestId)) as {
      aspects: string[];
      viewerIsEvaluator: boolean;
      candidates: { personId: string; evaluation: unknown }[];
    };
    expect(loaded.aspects).toEqual([
      { type: "text", label: "Field work and incident response", required: false },
    ]);
    expect(loaded.viewerIsEvaluator).toBe(true);

    const result = await runAction(cookie, requestId, {
      _action: "save-evaluation",
      personId: memberA.id,
      grade: "A",
      // The client never names the aspect: the server snapshots the job's
      // current text by index, so a forged text cannot reach the row.
      "aspect:0": "S",
      "aspect:1": "B",
      note: "Clear explanation of design.",
      _panel: "1",
    });
    expect(result).toEqual({ ok: true });
    const saved = await getEvaluationRequest(
      getDb(),
      { organizationId },
      { requestId, viewerPersonId: personId },
    );
    expect(saved?.items.find((item) => item.personId === memberA.id)?.evaluation).toMatchObject({
      grade: "A",
      aspectAnswers: [{ aspect: "Field work and incident response", type: "text", answer: "S" }],
      note: "Clear explanation of design.",
    });
    // The organization quick grade never moved.
    expect(await loadEvaluation({ organizationId }, { personId }, memberA.id)).toBeNull();
    // Revisit: the loader restores the saved values.
    const again = (await runLoader(cookie, requestId)) as {
      candidates: { personId: string; evaluation: { grade: string | null } | null }[];
    };
    expect(again.candidates.find((c) => c.personId === memberA.id)?.evaluation?.grade).toBe("A");

    // The marker-less leg keeps the byte-identical `?saved=1` redirect.
    const thrown = await thrownBy(() =>
      runAction(cookie, requestId, {
        _action: "save-evaluation",
        personId: memberB.id,
        grade: "",
        note: "",
      }),
    );
    expect(thrown).toBeInstanceOf(Response);
    expect((thrown as Response).status).toBe(302);
    expect((thrown as Response).headers.get("location")).toBe(
      `/evaluation-requests/${requestId}?saved=1`,
    );
    const done = await getEvaluationRequest(
      getDb(),
      { organizationId },
      { requestId, viewerPersonId: personId },
    );
    expect(done?.status).toBe("completed");
  });

  it("keeps requesters read-only and returns 400 not_evaluator on submission", async () => {
    const requester = await staffSession();
    const evaluator = await staffSession("evaluator");
    const member = await seedPerson("Candidate A");
    const { requestId } = await seedRequest(requester.personId, evaluator.personId, [member.id]);
    const loaded = (await runLoader(requester.cookie, requestId)) as {
      viewerIsEvaluator: boolean;
    };
    expect(loaded.viewerIsEvaluator).toBe(false);
    const refused = await runAction(requester.cookie, requestId, {
      _action: "save-evaluation",
      personId: member.id,
      grade: "A",
      note: "",
      _panel: "1",
    });
    expect(statusOf(refused)).toBe(400);
    expect(dataOf(refused)).toEqual({
      error: "Only the evaluator this request was sent to can save an evaluation.",
    });
    const saved = await getEvaluationRequest(
      getDb(),
      { organizationId },
      { requestId, viewerPersonId: requester.personId },
    );
    expect(saved?.items[0]?.evaluated).toBe(false);
  });

  it("AC6: reports missing.grade or missing.aspects with 400 and no writes for incomplete evaluations", async () => {
    const { cookie, personId } = await staffSession();
    const member = await seedPerson("Candidate A");
    const { requestId, jobId } = await seedRequest(personId, personId, [member.id]);
    await addEvaluationAspect(
      getDb(),
      { organizationId },
      { personId },
      {
        jobId,
        stage: "doc",
        aspect: {
          type: "choice",
          label: "Screening impression",
          required: true,
          options: ["Want to meet", "Decline"],
        },
      },
    );

    // A forged POST with NO grade key at all — the form's own required field.
    const noGrade = await runAction(cookie, requestId, {
      _action: "save-evaluation",
      personId: member.id,
      "aspect:0": "Want to meet",
      note: "",
      _panel: "1",
    });
    expect(statusOf(noGrade)).toBe(400);
    expect(dataOf(noGrade)).toMatchObject({
      personId: member.id,
      missing: { grade: true },
    });

    // A forged POST past the client check with the required aspect blank —
    // the choke's required_unanswered maps to the same field shape.
    const blank = await runAction(cookie, requestId, {
      _action: "save-evaluation",
      personId: member.id,
      grade: "A",
      note: "",
      _panel: "1",
    });
    expect(statusOf(blank)).toBe(400);
    expect(dataOf(blank)).toMatchObject({
      personId: member.id,
      missing: { aspects: [0] },
    });

    const saved = await getEvaluationRequest(
      getDb(),
      { organizationId },
      { requestId, viewerPersonId: personId },
    );
    expect(saved?.items[0]?.evaluated).toBe(false);

    // Answering the required aspect saves.
    const ok = await runAction(cookie, requestId, {
      _action: "save-evaluation",
      personId: member.id,
      grade: "A",
      "aspect:0": "Want to meet",
      note: "",
      _panel: "1",
    });
    expect(ok).toEqual({ ok: true });
    const done = await getEvaluationRequest(
      getDb(),
      { organizationId },
      { requestId, viewerPersonId: personId },
    );
    expect(done?.items[0]?.evaluation?.aspectAnswers).toEqual([
      { aspect: "Screening impression", type: "choice", answer: "Want to meet" },
    ]);
  });

  it("returns identical typed 400 without writes for unrelated person ids or oversized comments on both paths", async () => {
    const { cookie, personId } = await staffSession();
    const member = await seedPerson("Candidate A");
    const outsider = await seedPerson("Outsider");
    const { requestId } = await seedRequest(personId, personId, [member.id]);

    const forged = { _action: "save-evaluation", personId: outsider.id, grade: "A", note: "" };
    const bareForged = await runAction(cookie, requestId, forged);
    const markedForged = await runAction(cookie, requestId, { ...forged, _panel: "1" });
    expect(statusOf(bareForged)).toBe(400);
    expect(statusOf(markedForged)).toBe(400);
    expect(dataOf(markedForged)).toEqual(dataOf(bareForged));

    const long = {
      _action: "save-evaluation",
      personId: member.id,
      grade: "A",
      note: "a".repeat(EVALUATION_COMMENT_MAX_LENGTH + 1),
    };
    const bareLong = await runAction(cookie, requestId, long);
    const markedLong = await runAction(cookie, requestId, { ...long, _panel: "1" });
    expect(statusOf(bareLong)).toBe(400);
    expect(statusOf(markedLong)).toBe(400);
    expect(dataOf(markedLong)).toEqual(dataOf(bareLong));
    const saved = await getEvaluationRequest(
      getDb(),
      { organizationId },
      { requestId, viewerPersonId: personId },
    );
    expect(saved?.items[0]?.evaluated).toBe(false);
  });
});

describe("matching submitted answers by criterion name after changes", () => {
  const DEPTH = "Technical depth";
  const CONCERN = "Concerns";

  /** A request whose doc lane holds the two free-text aspects, and the page as the evaluator opened it. */
  async function openPage({ concernRequired = false } = {}) {
    const { cookie, personId } = await staffSession();
    const member = await seedPerson("Candidate A");
    const { requestId, jobId } = await seedRequest(personId, personId, [member.id]);
    const actor = { personId };
    for (const label of [DEPTH, CONCERN]) {
      await addEvaluationAspect(getDb(), { organizationId }, actor, {
        jobId,
        stage: "doc",
        aspect: { type: "text", label, required: label === CONCERN && concernRequired },
      });
    }
    const opened = (await runLoader(cookie, requestId)) as { aspects: Array<{ label: string }> };
    expect(opened.aspects.map((aspect) => aspect.label)).toEqual([DEPTH, CONCERN]);
    /** What the opened page posts: each field beside the name of the aspect it shows. */
    const post = (answers: Record<string, string>, extra: Record<string, string> = {}) =>
      runAction(cookie, requestId, {
        _action: "save-evaluation",
        personId: member.id,
        grade: "A",
        note: "",
        _panel: "1",
        ...Object.fromEntries(
          opened.aspects.flatMap((aspect, index) => [
            [`aspect-label:${index}`, aspect.label],
            [`aspect:${index}`, answers[aspect.label] ?? ""],
          ]),
        ),
        ...extra,
      });
    const saved = async () =>
      (
        await getEvaluationRequest(
          getDb(),
          { organizationId },
          { requestId, viewerPersonId: personId },
        )
      )?.items[0];
    return { jobId, actor, memberId: member.id, post, saved };
  }

  it("saves each answer with its original criterion after reordering", async () => {
    const { jobId, actor, post, saved } = await openPage();
    await moveEvaluationAspect(getDb(), { organizationId }, actor, {
      jobId,
      stage: "doc",
      from: 0,
      to: 1,
    });
    expect(await post({ [DEPTH]: "Depth answer", [CONCERN]: "Concerns answer" })).toEqual({
      ok: true,
    });
    expect((await saved())?.evaluation?.aspectAnswers).toEqual([
      { aspect: CONCERN, type: "text", answer: "Concerns answer" },
      { aspect: DEPTH, type: "text", answer: "Depth answer" },
    ]);
  });

  it("returns 400 with reload guidance and no writes for removed answered criteria", async () => {
    const { jobId, actor, post, saved } = await openPage();
    await removeEvaluationAspect(getDb(), { organizationId }, actor, {
      jobId,
      stage: "doc",
      index: 0,
    });
    const refused = await post({ [DEPTH]: "Depth answer", [CONCERN]: "Concerns answer" });
    expect(statusOf(refused)).toBe(400);
    expect(dataOf(refused)).toEqual({
      error: "The aspects were changed somewhere else. Reload the page and try again.",
    });
    expect((await saved())?.evaluated).toBe(false);
  });

  it("rejects duplicate criterion names with 400 without writing", async () => {
    const { post, saved } = await openPage();
    const refused = await post({ [DEPTH]: "Depth answer" }, { "aspect-label:1": DEPTH });
    expect(statusOf(refused)).toBe(400);
    expect(dataOf(refused)).toEqual({ error: "There is a problem with your submission." });
    expect((await saved())?.evaluated).toBe(false);
  });

  it("allows removed unanswered criteria and preserves remaining answers by name", async () => {
    const { jobId, actor, post, saved } = await openPage();
    await removeEvaluationAspect(getDb(), { organizationId }, actor, {
      jobId,
      stage: "doc",
      index: 0,
    });
    expect(await post({ [CONCERN]: "Concerns answer" })).toEqual({ ok: true });
    expect((await saved())?.evaluation?.aspectAnswers).toEqual([
      { aspect: CONCERN, type: "text", answer: "Concerns answer" },
    ]);
  });

  it("rejects new required criteria but leaves new optional criteria unanswered", async () => {
    const { jobId, actor, post, saved } = await openPage();
    await addEvaluationAspect(getDb(), { organizationId }, actor, {
      jobId,
      stage: "doc",
      aspect: { type: "text", label: "Optional addition", required: false },
    });
    expect(await post({ [DEPTH]: "Depth answer" })).toEqual({ ok: true });
    expect((await saved())?.evaluation?.aspectAnswers).toEqual([
      { aspect: DEPTH, type: "text", answer: "Depth answer" },
    ]);

    await addEvaluationAspect(getDb(), { organizationId }, actor, {
      jobId,
      stage: "doc",
      aspect: { type: "text", label: "Required addition", required: true },
    });
    const refused = await post({ [DEPTH]: "Rewritten answer" });
    expect(statusOf(refused)).toBe(400);
    expect(dataOf(refused)).toEqual({
      error: "The aspects were changed somewhere else. Reload the page and try again.",
    });
    // The first save stands untouched.
    expect((await saved())?.evaluation?.aspectAnswers).toEqual([
      { aspect: DEPTH, type: "text", answer: "Depth answer" },
    ]);
  });

  it("reports missing required answers by submitted position after reordering", async () => {
    const { jobId, actor, memberId, post } = await openPage({ concernRequired: true });
    // The page was opened with concerns second; the lane now holds it first.
    await moveEvaluationAspect(getDb(), { organizationId }, actor, {
      jobId,
      stage: "doc",
      from: 1,
      to: 0,
    });
    const refused = await post({ [DEPTH]: "Depth answer" });
    expect(statusOf(refused)).toBe(400);
    expect(dataOf(refused)).toMatchObject({ personId: memberId, missing: { aspects: [1] } });
  });
});

describe("rewrite action", () => {
  it("requires a staff session before rewrite-field and rejects unknown fields with 400", async () => {
    const { cookie, personId } = await staffSession();
    const member = await seedPerson("Candidate A");
    const { requestId } = await seedRequest(personId, personId, [member.id]);
    const unauthenticated = await thrownBy(() =>
      runAction(null, requestId, {
        _action: "rewrite-field",
        kind: "beautify",
        field: "evaluation.note",
        text: "Reviewed carefully",
      }),
    );
    expect(unauthenticated).toBeInstanceOf(Response);
    expect([302, 401]).toContain((unauthenticated as Response).status);
    const unknownField = await runAction(cookie, requestId, {
      _action: "rewrite-field",
      kind: "beautify",
      field: "not.a.field",
      text: "Reviewed carefully",
    });
    expect(statusOf(unknownField)).toBe(400);
  });
});

describe("handoff links", () => {
  it("loads the latest document handoffNote for matching interview job and person or null without records", async () => {
    const staff = await staffSession();
    const candidate = await seedPerson("Taro Candidate");
    const silent = await seedPerson("Hana Candidate");
    const seeded = await seedRequest(staff.personId, staff.personId, [candidate.id, silent.id]);

    // After a decline, reapplication and screening pass, read only the latest non-null decision.
    const requisitionId = first(
      await t.db
        .insert(requisitions)
        .values({ organizationId, jobId: seeded.jobId })
        .onConflictDoUpdate({
          target: [requisitions.organizationId, requisitions.jobId],
          set: { updatedAt: new Date() },
        })
        .returning(),
    ).id;
    const decide = async (to: "screening_passed" | "declined", note: string, when: string) => {
      const candidacy = first(
        await t.db
          .insert(candidacies)
          .values({
            organizationId,
            requisitionId,
            personId: candidate.id,
            state: "applied",
            appliedAt: new Date(when),
            stateChangedAt: new Date(when),
          })
          .returning(),
      );
      await transitionCandidacy(getDb(), staffRecordViewer({ organizationId }), {
        candidacyId: candidacy.id,
        to,
        occurredAt: new Date(when),
        docDecision: { aspectAnswers: [], handoffNote: note },
      });
    };
    await decide("declined", "First handoff", "2026-08-01T00:00:00Z");
    await decide("screening_passed", "Second handoff", "2026-08-02T00:00:00Z");

    // The workflow-filed shape: the interview lane is the handoff's reader.
    await t.db
      .update(evaluationRequests)
      .set({ origin: "interview" })
      .where(eq(evaluationRequests.id, seeded.requestId));

    const result = (await runLoader(staff.cookie, seeded.requestId)) as {
      view?: { candidates?: { personId: string; handoff: string | null }[] };
      candidates?: { personId: string; handoff: string | null }[];
    };
    const candidates =
      (result as { candidates?: { personId: string; handoff: string | null }[] }).candidates ??
      (result as { view?: { candidates?: { personId: string; handoff: string | null }[] } }).view
        ?.candidates ??
      [];
    const byId = new Map(candidates.map((entry) => [entry.personId, entry.handoff]));
    expect(byId.get(candidate.id)).toBe("Second handoff");
    expect(byId.get(silent.id)).toBeNull();
  });
});

describe("interview evaluation requests for agreed terms", () => {
  it("opens agreement requests for evaluators without requiring job title, job key or criteria", async () => {
    const { cookie, personId } = await staffSession();
    const member = await seedPerson("Candidate A");
    const agreement = first(
      await t.db
        .insert(agreements)
        .values({
          organizationId,
          personId: member.id,
          // A proposal-born record stands without a chat.
          origin: "proposal",
          recordedByPersonId: personId,
          recordedAt: new Date(),
          answer: "proceed",
          answeredAt: new Date(),
        })
        .returning(),
    );
    // The completion scan's filing on the seat, stood up directly.
    const request = first(
      await t.db
        .insert(evaluationRequests)
        .values({
          organizationId,
          jobId: null,
          agreementId: agreement.id,
          requesterPersonId: null,
          evaluatorPersonId: personId,
          origin: "interview",
        })
        .returning(),
    );
    await t.db
      .insert(evaluationRequestItems)
      .values({ organizationId, requestId: request.id, personId: member.id });
    const loaded = (await runLoader(cookie, request.id)) as {
      request: { id: string; jobId: string | null; agreementId: string | null; origin: string };
      jobTitle: string | null;
      aspects: unknown[];
      viewerIsEvaluator: boolean;
      candidates: { personId: string }[];
    };
    expect(loaded.request).toMatchObject({
      id: request.id,
      jobId: null,
      agreementId: agreement.id,
      origin: "interview",
    });
    expect(loaded.jobTitle).toBeNull();
    expect(loaded.aspects).toEqual([]);
    expect(loaded.viewerIsEvaluator).toBe(true);
    expect(loaded.candidates.map((candidate) => candidate.personId)).toEqual([member.id]);
  });
});

describe("job title and disclosed avatars for authorized request readers", () => {
  it("shows the restricted job title to the requested evaluator without a job assignment", async () => {
    const requester = await staffSession();
    const evaluator = await staffSession("evaluator");
    const member = await seedPerson("Candidate A");
    const { requestId, jobId } = await seedRequest(requester.personId, evaluator.personId, [
      member.id,
    ]);
    await saveJobPeople(
      getDb(),
      { organizationId },
      { jobId, actorPersonId: null, people: { owners: [requester.personId], interviewers: [] } },
    );
    await setJobAssigneeOnly(
      getDb(),
      { organizationId },
      { jobId, actorPersonId: requester.personId, assigneeOnly: true },
    );
    const loaded = (await runLoader(evaluator.cookie, requestId)) as { jobTitle: string | null };
    expect(loaded.jobTitle).toBe("SRE Lead");
  });

  it("returns signed card avatars only for disclosed candidates with storage and null after withdrawal", async () => {
    // Object storage configured for this test alone (the lane and CI hold it
    // unset); signing is local arithmetic and nothing is sent to the endpoint.
    vi.stubEnv("S3_BUCKET", "evaluation-read-pins");
    vi.stubEnv("S3_ACCESS_KEY_ID", "test-access-key");
    vi.stubEnv("S3_SECRET_ACCESS_KEY", "test-secret-key");
    vi.stubEnv("S3_ENDPOINT", "http://127.0.0.1:9");
    const { cookie, personId } = await staffSession();
    const open = await seedPerson("Identified Candidate");
    const withdrawn = await seedPerson("Withdrawn Candidate");
    const displayRefOf = (id: string) => `avatars/${id}/display.webp`;
    for (const candidate of [open, withdrawn]) {
      await t.db
        .update(persons)
        .set({
          avatarRef: `avatars/${candidate.id}/original.png`,
          avatarDisplayRef: displayRefOf(candidate.id),
        })
        .where(eq(persons.id, candidate.id));
      await grantConsent(getDb(), {
        personId: candidate.id,
        actorPersonId: candidate.id,
        granteeOrganizationId: organizationId,
        level: "full",
      });
    }
    await withdrawConsent(getDb(), {
      personId: withdrawn.id,
      actorPersonId: withdrawn.id,
      granteeOrganizationId: organizationId,
    });
    const { requestId } = await seedRequest(personId, personId, [open.id, withdrawn.id]);
    const loaded = (await runLoader(cookie, requestId)) as {
      candidates: { personId: string; avatarUrl: string | null }[];
    };
    const avatarOf = (id: string) =>
      loaded.candidates.find((candidate) => candidate.personId === id)?.avatarUrl;
    // The open candidate's URL is the control: storage is on and a ref signs.
    expect(avatarOf(open.id)).toContain(displayRefOf(open.id));
    expect(avatarOf(withdrawn.id)).toBeNull();
  });
});

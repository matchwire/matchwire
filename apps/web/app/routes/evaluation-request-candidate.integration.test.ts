import { recordProfileReturns } from "../testing/anonymous-profiles";
import { anonymousProfileResponse } from "../anonymous-profile-return.server";
import { randomUUID } from "node:crypto";
import {
  anonymousHandleOf,
  CANDIDATE_PROFILE_VERSION,
  JOB_POSTING_VERSION,
} from "@matchwire/schema";
import {
  closeDb,
  createImportSources,
  createStaffInvitation,
  declineMaterialRequest,
  getDb,
  grantMaterialShare,
  impressions,
  jobs,
  materialRequests,
  notificationDeliveries,
  organizations,
  persons,
  requestEvaluation,
  candidacies,
  requisitions,
  saveCandidateEvaluation,
  saveJobPeople,
  setJobAssigneeOnly,
  grantConsent,
  withdrawConsent,
} from "@matchwire/db";
import {
  createTestDb,
  first,
  type TestDb,
  truncateAll,
  surfaceForTest,
} from "@matchwire/db/testing";
import { candidateProfileSchema, MATERIAL_DISCLOSURE_SOURCE_KINDS } from "@matchwire/schema";
import { eq } from "drizzle-orm";
import { RouterContextProvider } from "react-router";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { acceptInvitation, signInStaff } from "../auth/staff-actions.server";
import { i18nextMiddleware } from "../i18n/i18next.server";
import { action, loader } from "./evaluation-request-candidate";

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

async function staffSession(
  role: "member" | "evaluator" | "admin" = "member",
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

async function seedCandidate(name: string) {
  const person = first(
    await t.db
      .insert(persons)
      .values({
        name,
        resume: candidateProfileSchema.parse({
          schemaVersion: CANDIDATE_PROFILE_VERSION,
          basics: { name, summary: "Five years in SRE.", label: "SRE" },
          skills: [
            { name: "Kubernetes", proficiency: { scale: "mw7", level: 4 } },
            { name: "Terraform" },
          ],
          work: [
            {
              name: "Former Employer Ltd.",
              position: "SRE",
              startDate: "2021-04",
              summary: "On-call design and incident response.",
            },
          ],
        }),
      })
      .returning(),
  );
  // The panel serves a pair an application created (the request follows the
  // interview lane), and applying writes the full grant (ADR-0200): the
  // fixture mirrors that so the identity assertions keep their subject.
  await grantConsent(t.db, {
    personId: person.id,
    actorPersonId: person.id,
    granteeOrganizationId: organizationId,
    level: "full",
  });
  return person;
}

/** One request (+ a candidacy so the pair has a relationship container for the résumé ask). */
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
  const requisition = first(
    await t.db.insert(requisitions).values({ organizationId, jobId: job.id }).returning(),
  );
  for (const personId of personIds) {
    await t.db.insert(candidacies).values({
      organizationId,
      requisitionId: requisition.id,
      personId,
      state: "applied",
      appliedAt: new Date(),
      stateChangedAt: new Date(),
    });
  }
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

async function runLoader(cookie: string, requestId: string, personId: string): Promise<unknown> {
  const request = new Request(
    `http://localhost/evaluation-requests/${requestId}/candidates/${personId}`,
    { headers: { cookie, "accept-language": "en" } },
  );
  const context = new RouterContextProvider();
  const params = { requestId, personId };
  let result: unknown;
  await i18nextMiddleware({ request, context, params } as never, async () => {
    const response = await anonymousProfileResponse({ request, context }, async () => {
      result = await loader({ request, params, context } as unknown as Parameters<
        typeof loader
      >[0]);
      return Response.json(result);
    });
    await response.text();
    return response;
  });
  return result;
}

async function runAction(
  cookie: string,
  requestId: string,
  personId: string,
  fields: Record<string, string>,
): Promise<unknown> {
  const form = new FormData();
  for (const [key, value] of Object.entries(fields)) form.set(key, value);
  const request = new Request(
    `http://localhost/evaluation-requests/${requestId}/candidates/${personId}`,
    { method: "POST", body: form, headers: { cookie, "accept-language": "en" } },
  );
  const context = new RouterContextProvider();
  const params = { requestId, personId };
  let result: unknown;
  await i18nextMiddleware({ request, context, params } as never, async () => {
    result = await action({ request, params, context } as unknown as Parameters<typeof action>[0]);
    return new Response(null);
  });
  return result;
}

const thrownBy = async (run: () => Promise<unknown>): Promise<unknown> =>
  run().then(
    () => undefined,
    (e: unknown) => e,
  );
const statusOfThrown = (thrown: unknown): number | undefined =>
  (thrown as { init?: { status?: number } }).init?.status;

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

describe("the blind projection (AC10)", () => {
  it("restores anonymous evaluation with handle only and no avatar or summary after withdrawal (ADR-0200)", async () => {
    const { cookie, personId } = await staffSession();
    const candidate = await seedCandidate("Withdrawn Candidate");
    const { requestId } = await seedRequest(personId, personId, [candidate.id]);
    const calls = await recordProfileReturns();
    await runLoader(cookie, requestId, candidate.id);
    expect(calls).toEqual([]);
    await withdrawConsent(getDb(), {
      personId: candidate.id,
      actorPersonId: candidate.id,
      granteeOrganizationId: organizationId,
    });
    const view = (await runLoader(cookie, requestId, candidate.id)) as Record<string, unknown>;
    expect(calls).toEqual([
      {
        channel: "web",
        surface: "evaluation-request-candidate",
        organizationId,
        personId: candidate.id,
        occurredAt: expect.any(String),
      },
    ]);
    expect(view.name).toBe(anonymousHandleOf(candidate.id));
    expect(view.avatarUrl).toBeNull();
    expect(view.summary).toBeNull();
    expect(view.skills).toEqual([
      { name: "Kubernetes", proficiencyLevel: 4 },
      { name: "Terraform" },
    ]);
    expect(JSON.stringify(view)).not.toContain("Withdrawn Candidate");
  });

  it("returns exactly {name, avatarUrl, summary, skills, work, materials, resumeRequest, resumeAsk}; intent/preferences/evaluation/candidacy appear at no depth; one open = one impression", async () => {
    const { cookie, personId } = await staffSession();
    const candidate = await seedCandidate("Ichiro Candidate");
    const { requestId } = await seedRequest(personId, personId, [candidate.id]);
    // An organization quick grade exists and must not leak through the panel.
    await saveCandidateEvaluation(
      getDb(),
      { organizationId },
      { personId: null },
      { personId: candidate.id, grade: "S", note: "Internal note" },
    );
    const view = (await runLoader(cookie, requestId, candidate.id)) as Record<string, unknown>;
    expect(Object.keys(view).sort()).toEqual(
      [
        "avatarUrl",
        "materials",
        "name",
        "resumeAsk",
        "resumeRequest",
        "skills",
        "summary",
        "work",
      ].sort(),
    );
    expect(view.name).toBe("Ichiro Candidate");
    expect(view.summary).toBe("Five years in SRE.");
    expect(view.skills).toEqual([
      { name: "Kubernetes", proficiencyLevel: 4 },
      { name: "Terraform" },
    ]);
    expect(view.work).toMatchObject([{ name: "Former Employer Ltd.", position: "SRE" }]);
    expect(view.resumeRequest).toEqual({ state: "none", requestedAt: null });
    expect(view.resumeAsk).toBe("available");
    const deep = keysDeep(view);
    for (const banned of ["intent", "preferences", "evaluation", "candidacy", "grade", "label"]) {
      expect(deep.has(banned), banned).toBe(false);
    }
    expect(JSON.stringify(view)).not.toContain("Internal note");
    const logged = await t.db.select().from(impressions);
    expect(logged).toHaveLength(1);
    expect(logged[0]?.surface).toBe("web:evaluation-request-candidate");
  });

  it("another request's candidate, a person outside this request's items, and an unrelated member all 404 alike", async () => {
    const { cookie, personId } = await staffSession();
    const other = await staffSession();
    const candidateA = await seedCandidate("Candidate A");
    const candidateB = await seedCandidate("Candidate B");
    const mine = await seedRequest(personId, personId, [candidateA.id]);
    const theirs = await seedRequest(other.personId, other.personId, [candidateB.id]);
    for (const [requestId, candidateId] of [
      [mine.requestId, candidateB.id],
      [theirs.requestId, candidateB.id],
      [mine.requestId, randomUUID()],
    ] as const) {
      const thrown = await thrownBy(() => runLoader(cookie, requestId, candidateId));
      expect(statusOfThrown(thrown)).toBe(404);
    }
    expect(await t.db.select().from(impressions)).toHaveLength(0);
    // The evaluator role opens it too — the request's visibility is the only gate.
    const evaluator = await staffSession("evaluator");
    const candidateC = await seedCandidate("Candidate C");
    const invited = await seedRequest(personId, evaluator.personId, [candidateC.id]);
    const view = (await runLoader(evaluator.cookie, invited.requestId, candidateC.id)) as {
      name: string;
    };
    expect(view.name).toBe("Candidate C");
  });
});

describe("requesting a resume (AC12)", () => {
  it("files ONE adhoc resume ask by the evaluator, notifies the candidate, reads back as open, and a second ask refuses already_open", async () => {
    const { cookie, personId } = await staffSession();
    const candidate = await seedCandidate("Ichiro Candidate");
    const { requestId, jobId } = await seedRequest(personId, personId, [candidate.id]);
    const result = await runAction(cookie, requestId, candidate.id, { _action: "request-resume" });
    expect(result).toMatchObject({ ok: true });
    const rows = await t.db.select().from(materialRequests);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      organizationId,
      jobId,
      personId: candidate.id,
      kind: "resume",
      origin: "adhoc",
      requestedByPersonId: personId,
      status: "open",
    });
    const deliveries = await t.db.select().from(notificationDeliveries);
    expect(deliveries.some((row) => row.kind === "material_request_received")).toBe(true);
    const view = (await runLoader(cookie, requestId, candidate.id)) as {
      resumeRequest: { state: string; requestedAt: string | null };
    };
    expect(view.resumeRequest.state).toBe("open");
    expect(typeof view.resumeRequest.requestedAt).toBe("string");
    const again = await runAction(cookie, requestId, candidate.id, { _action: "request-resume" });
    expect((again as { init?: { status?: number } }).init?.status).toBe(400);
    expect(await t.db.select().from(materialRequests)).toHaveLength(1);
  });

  it("allows assigned evaluators but not read-only admins to request resumes on restricted jobs and prevents requests after refusal", async () => {
    const assignee = await staffSession();
    const evaluator = await staffSession("evaluator");
    const admin = await staffSession("admin");
    const [asked, unasked] = [
      await seedCandidate("Ichiro Candidate"),
      await seedCandidate("Jiro Applicant"),
    ];
    const { requestId, jobId } = await seedRequest(assignee.personId, evaluator.personId, [
      asked.id,
      unasked.id,
    ]);
    await saveJobPeople(
      getDb(),
      { organizationId },
      {
        jobId,
        actorPersonId: assignee.personId,
        people: { owners: [assignee.personId], interviewers: [] },
      },
    );
    await setJobAssigneeOnly(
      getDb(),
      { organizationId },
      {
        jobId,
        assigneeOnly: true,
        actorPersonId: assignee.personId,
      },
    );
    const askOf = async (cookie: string, personId: string) =>
      ((await runLoader(cookie, requestId, personId)) as { resumeAsk: string }).resumeAsk;
    const refusalOf = (result: unknown) => {
      const refused = result as { init?: { status?: number }; data?: { error?: string } };
      return { status: refused.init?.status, error: refused.data?.error };
    };
    const notSent = { status: 400, error: "The résumé request was not sent." };

    // The admin reads the request, and reads that the ask is not theirs.
    expect(await askOf(admin.cookie, unasked.id)).toBe("not_you");
    expect(
      refusalOf(
        await runAction(admin.cookie, requestId, unasked.id, { _action: "request-resume" }),
      ),
    ).toEqual(notSent);
    expect(await t.db.select().from(materialRequests)).toHaveLength(0);

    // The evaluator the request names asks, as on a job the whole staff sees.
    expect(await askOf(evaluator.cookie, asked.id)).toBe("available");
    expect(
      await runAction(evaluator.cookie, requestId, asked.id, { _action: "request-resume" }),
    ).toMatchObject({ ok: true });
    const [row] = await t.db.select().from(materialRequests);
    expect(row).toMatchObject({
      jobId,
      personId: asked.id,
      requestedByPersonId: evaluator.personId,
      status: "open",
    });
    const received = () =>
      t.db
        .select()
        .from(notificationDeliveries)
        .then((rows) => rows.filter((delivery) => delivery.kind === "material_request_received"));
    expect(await received()).toHaveLength(1);

    // A declined ask stays declined from this side.
    if (row === undefined) throw new Error("no ask was filed");
    await declineMaterialRequest(getDb(), { requestId: row.id, actorPersonId: asked.id });
    for (const session of [evaluator, assignee]) {
      expect(await askOf(session.cookie, asked.id)).toBe("not_now");
      expect(
        refusalOf(
          await runAction(session.cookie, requestId, asked.id, { _action: "request-resume" }),
        ),
      ).toEqual(notSent);
    }
    expect(await t.db.select().from(materialRequests)).toHaveLength(1);
    expect(await received()).toHaveLength(1);
  });

  it("a person outside the request 404s on the ask and writes nothing", async () => {
    const { cookie, personId } = await staffSession();
    const candidate = await seedCandidate("Ichiro Candidate");
    const outsider = await seedCandidate("Out of scope");
    const { requestId } = await seedRequest(personId, personId, [candidate.id]);
    const thrown = await thrownBy(() =>
      runAction(cookie, requestId, outsider.id, { _action: "request-resume" }),
    );
    expect(statusOfThrown(thrown)).toBe(404);
    expect(await t.db.select().from(materialRequests)).toHaveLength(0);
  });
});

/**
 * Object storage configured, or not, for one test alone (the lane and CI hold
 * it unset, a maintainer's `.env` may not). Signing is local arithmetic:
 * nothing is sent to the endpoint.
 */
function stubStorage(configured: boolean): void {
  vi.stubEnv("S3_BUCKET", configured ? "evaluation-read-pins" : "");
  vi.stubEnv("S3_ACCESS_KEY_ID", configured ? "test-access-key" : "");
  vi.stubEnv("S3_SECRET_ACCESS_KEY", configured ? "test-secret-key" : "");
  vi.stubEnv("S3_ENDPOINT", "http://127.0.0.1:9");
}

describe("storage-specific panel responses", () => {
  it("returns signed avatars only for candidates disclosing their names and null after withdrawal", async () => {
    stubStorage(true);
    const { cookie, personId } = await staffSession();
    const open = await seedCandidate("Identified Candidate");
    const withdrawn = await seedCandidate("Withdrawn Candidate");
    const displayRefOf = (id: string) => `avatars/${id}/display.webp`;
    for (const candidate of [open, withdrawn]) {
      await t.db
        .update(persons)
        .set({
          avatarRef: `avatars/${candidate.id}/original.png`,
          avatarDisplayRef: displayRefOf(candidate.id),
        })
        .where(eq(persons.id, candidate.id));
    }
    const { requestId } = await seedRequest(personId, personId, [open.id, withdrawn.id]);
    await withdrawConsent(getDb(), {
      personId: withdrawn.id,
      actorPersonId: withdrawn.id,
      granteeOrganizationId: organizationId,
    });
    const openView = (await runLoader(cookie, requestId, open.id)) as { avatarUrl: unknown };
    const withdrawnView = (await runLoader(cookie, requestId, withdrawn.id)) as {
      avatarUrl: unknown;
    };
    // The open candidate's URL is the control: storage is on and a ref signs.
    expect(openView.avatarUrl).toContain(displayRefOf(open.id));
    expect(withdrawnView.avatarUrl).toBeNull();
  });

  it("shows stored files only with storage configured and pasted materials in either environment", async () => {
    const [, storedDocumentKind, pastedKind] = MATERIAL_DISCLOSURE_SOURCE_KINDS;
    const { cookie, personId } = await staffSession();
    const candidate = await seedCandidate("Ichiro Candidate");
    const { requestId } = await seedRequest(personId, personId, [candidate.id]);
    const shelf = await createImportSources(getDb(), {
      personId: candidate.id,
      thumbnails: false,
      sources: [
        {
          kind: pastedKind,
          ref: "",
          label: "Work history (pasted)",
          content: "Work history text.",
        },
        {
          kind: storedDocumentKind,
          ref: `imports/${randomUUID()}/resume.pdf`,
          label: "Work history.pdf",
        },
      ],
    });
    for (const material of shelf) {
      await grantMaterialShare(getDb(), {
        personId: candidate.id,
        actorPersonId: candidate.id,
        materialId: material.id,
        granteeOrganizationId: organizationId,
      });
    }
    const labelsOf = async () =>
      (
        (await runLoader(cookie, requestId, candidate.id)) as { materials: { label: string }[] }
      ).materials
        .map((material) => material.label)
        .sort();

    stubStorage(true);
    expect(await labelsOf()).toEqual(["Work history (pasted)", "Work history.pdf"].sort());
    stubStorage(false);
    expect(await labelsOf()).toEqual(["Work history (pasted)"]);
  });
});

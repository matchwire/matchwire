import { randomUUID } from "node:crypto";
import {
  candidacies,
  candidacyDecisionRecords,
  candidacyTransitions,
  closeDb,
  createStaffInvitation,
  getDb,
  jobEvaluationForms,
  jobs,
  organizations,
  persons,
} from "@matchwire/db";
import {
  createTestDb,
  first,
  type TestDb,
  truncateAll,
  openCandidacyForTest,
} from "@matchwire/db/testing";
import { RouterContextProvider } from "react-router";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { acceptInvitation, signInStaff } from "../auth/staff-actions.server";
import { i18nextMiddleware } from "../i18n/i18next.server";
import { action } from "./decisions";
import { CANDIDATE_PROFILE_VERSION, JOB_POSTING_VERSION } from "@matchwire/schema";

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

function cookieOf(headers: Headers): string {
  return headers
    .getSetCookie()
    .map((line) => line.split(";")[0])
    .join("; ");
}

async function staffCookie(): Promise<string> {
  const email = `staff-${randomUUID()}@example.com`;
  const password = "staff password 123";
  const created = await createStaffInvitation(
    getDb(),
    { organizationId },
    { email, role: "member", invitedByPersonId: inviterId },
  );
  const accepted = await acceptInvitation(new Request("http://localhost/org/invite"), {
    token: created.token,
    name: "Decision maker",
    password,
  });
  if (!accepted.ok) throw new Error("invitation acceptance failed");
  const signedIn = await signInStaff(new Request("http://localhost/org/signin"), {
    email,
    password,
  });
  if (!signedIn.ok) throw new Error("staff sign-in failed");
  return cookieOf(signedIn.headers);
}

async function postDecide(cookie: string, fields: Record<string, string>): Promise<unknown> {
  const form = new FormData();
  form.set("_action", "decide");
  for (const [key, value] of Object.entries(fields)) form.set(key, value);
  const request = new Request("http://localhost/org/decisions", {
    method: "POST",
    body: form,
    headers: { cookie },
  });
  const context = new RouterContextProvider();
  let result: unknown;
  await i18nextMiddleware({ request, context, params: {} } as never, async () => {
    result = await action({ request, context, params: {} } as unknown as Parameters<
      typeof action
    >[0]);
    return new Response(null);
  });
  return result;
}

describe("required document review fields on /decisions", () => {
  it("rejects both actions with 400 required_unanswered when criterion answers are absent", async () => {
    const cookie = await staffCookie();
    const candidate = first(
      await t.db
        .insert(persons)
        .values({
          name: "Taro Candidate",
          resume: { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name: "Taro Candidate" } },
        })
        .returning(),
    );
    const jobId = first(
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
          publishedAt: new Date(),
        })
        .returning(),
    ).id;
    await t.db.insert(jobEvaluationForms).values({
      jobId,
      organizationId,
      aspects: {
        doc: [
          {
            type: "choice",
            label: "Screening impression",
            required: true,
            options: ["Want to meet", "Decline"],
          },
        ],
        interview: [],
      },
    });
    const { candidacy } = await openCandidacyForTest(t.db, { personId: candidate.id, jobId });

    const passed = (await postDecide(cookie, {
      kind: "advance",
      candidacyId: candidacy.id,
      to: "screening_passed",
    })) as { data?: { refused?: string }; init?: { status?: number } };
    expect(passed.init?.status).toBe(400);
    expect(passed.data?.refused).toBe("required_unanswered");

    const declined = (await postDecide(cookie, {
      kind: "advance",
      candidacyId: candidacy.id,
      to: "declined",
      declineKind: "requirements_unmet",
    })) as { data?: { refused?: string }; init?: { status?: number } };
    expect(declined.init?.status).toBe(400);
    expect(declined.data?.refused).toBe("required_unanswered");
  });
});

describe("decision card submission", () => {
  async function seedForWire() {
    const cookie = await staffCookie();
    const candidate = first(
      await t.db
        .insert(persons)
        .values({
          name: "Hana Candidate",
          resume: { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name: "Hana Candidate" } },
        })
        .returning(),
    );
    const jobId = first(
      await t.db
        .insert(jobs)
        .values({
          organizationId,
          title: "Platform Engineer",
          posting: {
            schemaVersion: JOB_POSTING_VERSION,
            title: "Platform Engineer",
            description: "Build the platform.",
            hiringOrganization: { name: "matchwire" },
          },
          publishedAt: new Date(),
        })
        .returning(),
    ).id;
    await t.db.insert(jobEvaluationForms).values({
      jobId,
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
            label: "Questions for the interview",
            required: false,
            options: ["Design depth", "Conditions"],
          },
        ],
        interview: [],
      },
    });
    const { candidacy } = await openCandidacyForTest(t.db, { personId: candidate.id, jobId });
    return { cookie, candidacyId: candidacy.id };
  }

  it("matches docStage by index against server definitions and records transition and snapshot", async () => {
    const { cookie, candidacyId } = await seedForWire();
    const result = (await postDecide(cookie, {
      kind: "advance",
      candidacyId,
      to: "screening_passed",
      docStage: "1",
      "aspect:0": "Want to meet",
      "aspect:1": "Conditions",
      decidingNote: " Implementation and communication ",
      handoffNote: "Explore design rationale",
    })) as { ok?: boolean };
    expect(result.ok).toBe(true);
    const [candidacy] = await t.db.select().from(candidacies);
    expect(candidacy?.state).toBe("screening_passed");
    const records = await t.db.select().from(candidacyDecisionRecords);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      stage: "doc",
      aspectAnswers: [
        { aspect: "Screening impression", type: "choice", answer: "Want to meet" },
        { aspect: "Questions for the interview", type: "multi", answer: ["Conditions"] },
      ],
      decidingNote: "Implementation and communication",
      handoffNote: "Explore design rationale",
    });
  });

  /** The card's post as it was opened on the seeded lane: each field beside the name of the aspect it shows. */
  const openedCardFields = (candidacyId: string) => ({
    kind: "advance",
    candidacyId,
    to: "screening_passed",
    docStage: "1",
    "aspect-label:0": "Screening impression",
    "aspect:0": "Want to meet",
    "aspect-label:1": "Questions for the interview",
    "aspect:1": "Conditions",
  });
  const seededLane = async () => first(await t.db.select().from(jobEvaluationForms)).aspects.doc;

  it("keeps answers with their original criterion names after reordering", async () => {
    const { cookie, candidacyId } = await seedForWire();
    const [impression, points] = await seededLane();
    if (impression === undefined || points === undefined) throw new Error("lane not seeded");
    await t.db
      .update(jobEvaluationForms)
      .set({ aspects: { doc: [points, impression], interview: [] } });
    const result = (await postDecide(cookie, openedCardFields(candidacyId))) as { ok?: boolean };
    expect(result.ok).toBe(true);
    const records = await t.db.select().from(candidacyDecisionRecords);
    expect(records.map((record) => record.aspectAnswers)).toEqual([
      [
        { aspect: "Questions for the interview", type: "multi", answer: ["Conditions"] },
        { aspect: "Screening impression", type: "choice", answer: "Want to meet" },
      ],
    ]);
  });

  it("rejects removed answered criteria with 400 aspects_changed without altering selection or history", async () => {
    const { cookie, candidacyId } = await seedForWire();
    const [, points] = await seededLane();
    if (points === undefined) throw new Error("lane not seeded");
    await t.db.update(jobEvaluationForms).set({ aspects: { doc: [points], interview: [] } });
    const refused = (await postDecide(cookie, openedCardFields(candidacyId))) as {
      data?: { refused?: string };
      init?: { status?: number };
    };
    expect(refused.init?.status).toBe(400);
    expect(refused.data).toEqual({ refused: "aspects_changed" });
    const [candidacy] = await t.db.select().from(candidacies);
    expect(candidacy?.state).toBe("applied");
    expect(await t.db.select().from(candidacyDecisionRecords)).toHaveLength(0);
    expect(await t.db.select().from(candidacyTransitions)).toHaveLength(0);
  });

  it("returns missingIndices on 400 required_unanswered for field mapping", async () => {
    const { cookie, candidacyId } = await seedForWire();
    const refused = (await postDecide(cookie, {
      kind: "advance",
      candidacyId,
      to: "screening_passed",
      docStage: "1",
      "aspect:1": "Conditions",
    })) as { data?: { refused?: string; missingIndices?: number[] }; init?: { status?: number } };
    expect(refused.init?.status).toBe(400);
    expect(refused.data?.refused).toBe("required_unanswered");
    expect(refused.data?.missingIndices).toEqual([0]);
  });

  it("rejects oversized notes with invalid_submission without writes", async () => {
    const { cookie, candidacyId } = await seedForWire();
    const refused = (await postDecide(cookie, {
      kind: "advance",
      candidacyId,
      to: "screening_passed",
      docStage: "1",
      "aspect:0": "Want to meet",
      decidingNote: "a".repeat(501),
    })) as { data?: { refused?: string }; init?: { status?: number } };
    expect(refused.init?.status).toBe(400);
    expect(refused.data?.refused).toBe("invalid_submission");
    expect(await t.db.select().from(candidacyDecisionRecords)).toHaveLength(0);
    const [candidacy] = await t.db.select().from(candidacies);
    expect(candidacy?.state).toBe("applied");
  });
});

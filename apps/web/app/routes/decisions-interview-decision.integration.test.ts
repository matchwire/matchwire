import { signUpCandidate } from "../auth/candidate-actions.server";
import { randomUUID } from "node:crypto";
import {
  candidacies,
  candidacyDecisionRecords,
  candidacyTransitions,
  closeDb,
  confirmInterviewSlot,
  createStaffInvitation,
  getDb,
  interviewSlots,
  jobs,
  organizations,
  persons,
  staffRecordViewer,
  transitionCandidacy,
} from "@matchwire/db";
import {
  createTestDb,
  recordSelectionCommits,
  first,
  type TestDb,
  truncateAll,
  openCandidacyForTest,
  seedInterviewSlotForTest,
} from "@matchwire/db/testing";
import { eq } from "drizzle-orm";
import { RouterContextProvider } from "react-router";
import { onTestFinished, afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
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

async function postDecide(
  cookie: string,
  fields: Record<string, string>,
  candidate?: { gpc: boolean },
): Promise<unknown> {
  const form = new FormData();
  form.set("_action", "decide");
  for (const [key, value] of Object.entries(fields)) form.set(key, value);
  const request = new Request(
    candidate ? "http://localhost/decisions" : "http://localhost/org/decisions",
    {
      method: "POST",
      body: form,
      headers: { cookie, ...(candidate?.gpc && { "Sec-GPC": "1" }) },
    },
  );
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

/** A candidacy at interviewing whose confirmed slot already completed. */
async function seedDoneInterview(
  personId?: string,
): Promise<{ candidacyId: string; slotId: string }> {
  const db = getDb();
  const jobId = first(
    await t.db
      .insert(jobs)
      .values({
        organizationId,
        title: "SRE",
        posting: {
          schemaVersion: JOB_POSTING_VERSION,
          title: "SRE",
          description: "Reliability design.",
          hiringOrganization: { name: "Hiring Company" },
        },
        publishedAt: new Date(),
      })
      .returning(),
  ).id;
  const candidateId =
    personId ??
    first(
      await t.db
        .insert(persons)
        .values({
          name: "Taro Candidate",
          email: `candidate-${randomUUID()}@example.com`,
          resume: { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name: "Taro Candidate" } },
        })
        .returning(),
    ).id;
  const { candidacy } = await openCandidacyForTest(db, { personId: candidateId, jobId });
  await transitionCandidacy(db, staffRecordViewer({ organizationId }), {
    candidacyId: candidacy.id,
    to: "interviewing",
  });
  const slot = await seedInterviewSlotForTest(
    db,
    { organizationId },
    {
      candidacyId: candidacy.id,
      startsAt: new Date(Date.now() - 24 * 60 * 60 * 1000),
    },
  );
  await confirmInterviewSlot(db, { organizationId }, { slotId: slot.id });
  return { candidacyId: candidacy.id, slotId: slot.id };
}

async function ledgerRows(candidacyId: string) {
  return await t.db
    .select()
    .from(candidacyDecisionRecords)
    .where(eq(candidacyDecisionRecords.candidacyId, candidacyId));
}

async function transitionCount(candidacyId: string): Promise<number> {
  return (
    await t.db
      .select({ id: candidacyTransitions.id })
      .from(candidacyTransitions)
      .where(eq(candidacyTransitions.candidacyId, candidacyId))
  ).length;
}

describe("post-interview decision submissions", () => {
  it("honours GPC per candidate answer without losing the prior verdict", async () => {
    const email = `candidate-${randomUUID()}@example.test`;
    const signed = await signUpCandidate(new Request("http://localhost/signin"), {
      email,
      password: "correct horse battery",
    });
    if (!signed.ok) throw new Error("candidate sign-up failed");
    const personId = first(await t.db.select().from(persons).where(eq(persons.email, email))).id;
    const { candidacyId, slotId } = await seedDoneInterview(personId);
    const calls = await recordSelectionCommits(onTestFinished);
    const send = (gpc: boolean) =>
      postDecide(
        cookieOf(signed.headers),
        { kind: "continue", slotId, verdict: "continue" },
        { gpc },
      );
    expect(await send(true)).toMatchObject({ ok: true });
    expect(calls).toEqual([]);
    expect(await send(false)).toMatchObject({ ok: true });
    const slot = first(
      await t.db.select().from(interviewSlots).where(eq(interviewSlots.id, slotId)),
    );
    expect(calls).toStrictEqual([
      {
        event: "interview_continued",
        occurrenceId: expect.any(String),
        personId,
        organizationId,
        candidacyId,
        slotId,
        occurredAt: slot.candidateVerdictAt?.toISOString(),
        previouslyContinued: true,
      },
    ]);
  });

  it("records the passing verdict and interview reason without advancing the candidacy", async () => {
    const cookie = await staffCookie();
    const { candidacyId, slotId } = await seedDoneInterview();
    const before = await transitionCount(candidacyId);
    const result = await postDecide(cookie, {
      kind: "advance",
      verdictOp: "record",
      slotId,
      verdict: "passed",
      interviewStage: "1",
      decidingNote: "  Explains design decisions clearly  ",
    });
    expect(result).toEqual({ ok: true });
    const slot = first(
      await t.db.select().from(interviewSlots).where(eq(interviewSlots.id, slotId)),
    );
    expect(slot.employerVerdict).toBe("passed");
    // AC2: keeping the stage adds no candidacy_transitions rows.
    expect(
      first(await t.db.select().from(candidacies).where(eq(candidacies.id, candidacyId))).state,
    ).toBe("interviewing");
    expect(await transitionCount(candidacyId)).toBe(before);
    const rows = await ledgerRows(candidacyId);
    expect(rows).toHaveLength(1);
    // Trim at the boundary before recording the interview. Evaluation items own the original answers.
    expect(rows[0]).toMatchObject({
      stage: "interview",
      aspectAnswers: [],
      decidingNote: "Explains design decisions clearly",
      handoffNote: null,
    });
  });

  it("moves the candidacy to declined and records the interview decision note", async () => {
    const cookie = await staffCookie();
    const { candidacyId, slotId } = await seedDoneInterview();
    const result = await postDecide(cookie, {
      kind: "advance",
      verdictOp: "record",
      slotId,
      verdict: "declined",
      declineKind: "requirements_unmet",
      interviewStage: "1",
      decidingNote: "Below required skill level",
    });
    expect(result).toEqual({ ok: true });
    expect(
      first(await t.db.select().from(candidacies).where(eq(candidacies.id, candidacyId))).state,
    ).toBe("declined");
    const rows = await ledgerRows(candidacyId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ stage: "interview" });
  });

  it("omits blank decision notes without writing a record", async () => {
    const cookie = await staffCookie();
    const { candidacyId, slotId } = await seedDoneInterview();
    const result = await postDecide(cookie, {
      kind: "advance",
      verdictOp: "record",
      slotId,
      verdict: "passed",
      interviewStage: "1",
      decidingNote: "   ",
    });
    expect(result).toEqual({ ok: true });
    expect(await ledgerRows(candidacyId)).toHaveLength(0);
  });

  it("rejects oversized notes with 400 invalid_submission and no writes", async () => {
    const cookie = await staffCookie();
    const { candidacyId, slotId } = await seedDoneInterview();
    const result = (await postDecide(cookie, {
      kind: "advance",
      verdictOp: "record",
      slotId,
      verdict: "passed",
      interviewStage: "1",
      decidingNote: "a".repeat(501),
    })) as { init?: { status?: number }; data?: unknown };
    expect(result.init?.status).toBe(400);
    expect(result.data).toEqual({ refused: "invalid_submission" });
    const slot = first(
      await t.db.select().from(interviewSlots).where(eq(interviewSlots.id, slotId)),
    );
    expect(slot.employerVerdict).toBeNull();
    expect(await ledgerRows(candidacyId)).toHaveLength(0);
  });
});

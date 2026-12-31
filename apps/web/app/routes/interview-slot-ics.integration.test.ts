import { randomUUID } from "node:crypto";
import {
  answerAgreement,
  closeDb,
  confirmInterviewSlot,
  createStaffInvitation,
  findOpenThreadForPair,
  getDb,
  interviewSlots,
  jobs,
  organizations,
  orgMemberships,
  persons,
  proposeConversationInterviewSlot,
  recordAgreement,
  threadParticipants,
  threads,
} from "@matchwire/db";
import {
  createTestDb,
  first,
  futureSlotStart,
  icsUtcStamp,
  type TestDb,
  truncateAll,
  openCandidacyForTest,
  reachMutualForTest,
} from "@matchwire/db/testing";
import type { JobContact } from "@matchwire/schema";
import { eq, sql } from "drizzle-orm";
import { RouterContextProvider } from "react-router";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { signUpCandidate } from "../auth/candidate-actions.server";
import { acceptInvitation, signInStaff } from "../auth/staff-actions.server";
import { i18nextMiddleware } from "../i18n/i18next.server";
import { action, loader } from "./interview-slot-ics";
import { CANDIDATE_PROFILE_VERSION, JOB_POSTING_VERSION } from "@matchwire/schema";

let t: TestDb;
let previousUrl: string | undefined;
let organizationId: string;
let otherOrganizationId: string;
let inviterId: string;

// Slot instants are derived from the run's clock: a fixed
// future date here expires and turns the 200 paths red. confirmedAt is a
// backdated, self-contained instant — DTSTAMP derives from it, not from now.
const startsAt = futureSlotStart(9);
const endsAt = new Date(startsAt.getTime() + 60 * 60 * 1000);
const confirmedAt = new Date("2026-07-20T09:30:00.000Z");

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
  otherOrganizationId = first(
    await t.db
      .insert(organizations)
      .values({ name: "Separate Company", requireStaffTwoFactor: false })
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

async function staffCookie(
  role: "member" | "evaluator" = "member",
  inOrganizationId: string = organizationId,
): Promise<string> {
  const email = `staff-${randomUUID()}@example.com`;
  const password = "staff password 123";
  const created = await createStaffInvitation(
    getDb(),
    { organizationId: inOrganizationId },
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
  return cookieOf(signedIn.headers);
}

async function candidateSession(): Promise<{ cookie: string; personId: string }> {
  const email = `cand-${randomUUID()}@example.com`;
  const result = await signUpCandidate(
    new Request("http://localhost/signin", { headers: { "accept-language": "en" } }),
    { email, password: "correct horse battery" },
  );
  const hasSignUpFailed = !("ok" in result && result.ok);
  if (hasSignUpFailed) throw new Error("sign-up failed");
  const cookie = cookieOf(result.headers);
  const rows = await t.db.select().from(persons).where(eq(persons.email, email));
  const person = rows.at(-1);
  if (person === undefined) throw new Error("sign-up anchored no person");
  // Sign-up creates a NAMELESS profile; the ICS summary reads the
  // person's name, so stamp the fixture name directly.
  await t.db
    .update(persons)
    .set({
      name: "Taro Candidate",
      resume: sql`jsonb_set(resume, '{basics,name}', to_jsonb('Taro Candidate'::text))`,
    })
    .where(eq(persons.id, person.id));
  return { cookie, personId: person.id };
}

async function seedJob(title = "Founding Engineer"): Promise<string> {
  return first(
    await t.db
      .insert(jobs)
      .values({
        organizationId,
        title,
        posting: {
          schemaVersion: JOB_POSTING_VERSION,
          title,
          description: "Build the marketplace.",
          hiringOrganization: { name: "matchwire" },
        },
        publishedAt: new Date(),
      })
      .returning(),
  ).id;
}

/** A confirmed candidacy-lane slot for the person (via the real apply choke). */
async function seedCandidacySlot(
  personId: string,
  status: "proposed" | "confirmed" | "cancelled" = "confirmed",
  overrides: { contact?: JobContact; postingContact?: JobContact; openEnded?: boolean } = {},
) {
  const jobId = await seedJob();
  if (overrides.postingContact !== undefined) {
    await t.db
      .update(jobs)
      .set({
        posting: sql`${jobs.posting} || ${JSON.stringify({ contact: overrides.postingContact })}::jsonb`,
      })
      .where(eq(jobs.id, jobId));
  }
  const applied = await openCandidacyForTest(getDb(), { personId, jobId });
  // The mutual reach opens the name under the default identity policy.
  await reachMutualForTest(getDb(), { personId, jobId });
  const slot = first(
    await t.db
      .insert(interviewSlots)
      .values({
        organizationId,
        candidacyId: applied.candidacy.id,
        startsAt,
        endsAt: overrides.openEnded === true ? null : endsAt,
        status,
        ...(status === "confirmed" && { confirmedAt }),
        ...(overrides.contact !== undefined && { contact: overrides.contact }),
      })
      .returning(),
  );
  return { slot, jobId, candidacyId: applied.candidacy.id };
}

/** Run the loader inside the real i18n middleware (getInstance(context)). */
async function runLoader(slotId: string, cookie?: string): Promise<Response> {
  const request = new Request(`http://localhost/interview-slots/${slotId}/calendar.ics`, {
    headers: {
      "accept-language": "en",
      ...(cookie !== undefined && { cookie }),
    },
  });
  const context = new RouterContextProvider();
  let result!: Response;
  await (
    i18nextMiddleware as unknown as (
      args: { request: Request; context: RouterContextProvider; params: Record<string, string> },
      next: () => Promise<unknown>,
    ) => Promise<unknown>
  )({ request, context, params: { slotId } }, async () => {
    try {
      result = (await loader({ request, params: { slotId }, context } as never)) as Response;
    } catch (thrown) {
      result = thrown as Response;
    }
    return undefined;
  });
  return result;
}

const statusOf = (thrown: unknown): number | undefined =>
  thrown instanceof Response
    ? thrown.status
    : (thrown as { init?: { status?: number } }).init?.status;

describe("/interview-slots/:slotId/calendar.ics", () => {
  it("AC8: the candidate downloads their own candidacy-lane confirmed slot (Interview vocabulary, exact headers)", async () => {
    const { cookie, personId } = await candidateSession();
    const { slot, jobId } = await seedCandidacySlot(personId);
    const response = await runLoader(slot.id, cookie);
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toBe(
      "text/calendar; charset=utf-8; method=PUBLISH",
    );
    expect(response.headers.get("Content-Disposition")).toBe(
      'attachment; filename="matchwire-interview.ics"',
    );
    const body = (await response.text()).replaceAll("\r\n ", "");
    expect(body).toContain(`UID:mw-slot-${slot.id}@matchwire`);
    expect(body).toContain(`DTSTART:${icsUtcStamp(startsAt)}`);
    expect(body).toContain(`DTEND:${icsUtcStamp(endsAt)}`);
    expect(body).toContain("DTSTAMP:20260720T093000Z");
    expect(body).toContain("SUMMARY:Interview: Founding Engineer at Hiring Company");
    expect(body).toContain(`URL:http://localhost/engagements/${jobId}`);
    // Disclosure: no email addresses cross (B2).
    expect(body).not.toContain("@example.com");
    expect(body).not.toContain("ATTENDEE");
  });

  it("AC8: a multi-organization candidate downloads a slot outside the session's floating organization", async () => {
    const { cookie, personId } = await candidateSession();
    const { slot } = await seedCandidacySlot(personId);
    // The person's LATEST conversation lives in the OTHER organization, so
    // the candidate session's ambient `organizationId` resolves there — the
    // slot's org and the session's org now differ. An org-scoped ownership
    // read would turn this legitimate slot into a false 404; the
    // person-scoped read must not.
    const foreignJobId = first(
      await t.db
        .insert(jobs)
        .values({
          organizationId: otherOrganizationId,
          title: "Other Role",
          posting: {
            schemaVersion: JOB_POSTING_VERSION,
            title: "Other Role",
            description: "Elsewhere.",
            hiringOrganization: { name: "Separate Company" },
          },
          publishedAt: new Date(),
        })
        .returning(),
    ).id;
    const laterThread = first(
      await t.db
        .insert(threads)
        .values({
          organizationId: otherOrganizationId,
          subjectKind: "job",
          subjectRef: foreignJobId,
          // Strictly later than every seeded thread — the session resolver
          // anchors on the latest conversation deterministically.
          createdAt: new Date(Date.now() + 60_000),
        })
        .returning(),
    );
    await t.db.insert(threadParticipants).values({
      organizationId: otherOrganizationId,
      threadId: laterThread.id,
      personId,
      role: "candidate",
    });

    const response = await runLoader(slot.id, cookie);
    expect(response.status).toBe(200);
    const body = (await response.text()).replaceAll("\r\n ", "");
    expect(body).toContain(`UID:mw-slot-${slot.id}@matchwire`);
    expect(body).toContain("SUMMARY:Interview: Founding Engineer at Hiring Company");
  });

  it("AC8: full staff downloads with the candidate display name and the pipeline room link", async () => {
    const { personId } = await candidateSession();
    const { slot, jobId, candidacyId } = await seedCandidacySlot(personId);
    const cookie = await staffCookie();
    const response = await runLoader(slot.id, cookie);
    expect(response.status).toBe(200);
    const body = (await response.text()).replaceAll("\r\n ", "");
    expect(body).toContain("SUMMARY:Interview: Taro Candidate");
    expect(body).toContain(`URL:http://localhost/jobs/${jobId}/pipeline/${candidacyId}`);

    // A second candidacy (open-ended slot) rooms in ITS pipeline — the room
    // is always the candidacy's, never a message thread.
    const second = await seedCandidacySlot(personId, "confirmed", { openEnded: true });
    const secondResponse = await runLoader(second.slot.id, cookie);
    expect(secondResponse.status).toBe(200);
    const secondBody = (await secondResponse.text()).replaceAll("\r\n ", "");
    expect(secondBody).toContain("SUMMARY:Interview: Taro Candidate");
    expect(secondBody).not.toContain("DTEND");
    expect(secondBody).toContain(
      `URL:http://localhost/jobs/${second.jobId}/pipeline/${second.candidacyId}`,
    );
  });

  it("a slot on the agreed terms says Interview: agreed terms with {organizationName} to the candidate with the agreement's chat as the room; staff room in /messages", async () => {
    const { personId, cookie: candidateCookie } = await candidateSession();
    const jobId = await seedJob();
    const recorder = first(
      await t.db
        .insert(persons)
        .values({
          name: "Taro Record",
          resume: { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name: "Taro Record" } },
        })
        .returning(),
    );
    // The recorder is not the job's staff: as an admin they hold the company's
    // voice in the chat and may record the terms.
    await t.db
      .insert(orgMemberships)
      .values({ organizationId, personId: recorder.id, role: "admin" });
    await reachMutualForTest(getDb(), { personId, jobId, employerToken: recorder.subjectToken });
    const room = await findOpenThreadForPair(getDb(), { organizationId, personId });
    if (room === undefined) throw new Error("the mutual did not open the pair's chat");
    const { agreementId } = await recordAgreement(
      getDb(),
      { organizationId },
      { actorPersonId: recorder.id, threadId: room.id },
    );
    const [person] = await t.db.select().from(persons).where(eq(persons.id, personId));
    await answerAgreement(getDb(), {
      personToken: person?.subjectToken ?? "",
      agreementId,
      answer: "proceed",
    });
    const slot = await proposeConversationInterviewSlot(
      getDb(),
      { organizationId },
      { topic: { kind: "agreement", agreementId }, personId, startsAt, endsAt },
    );
    await confirmInterviewSlot(getDb(), { organizationId }, { slotId: slot.id });

    const response = await runLoader(slot.id, candidateCookie);
    expect(response.status).toBe(200);
    const candidateBody = (await response.text()).replaceAll("\r\n ", "");
    expect(candidateBody).toContain("SUMMARY:Interview: agreed terms with Hiring Company");
    expect(candidateBody).not.toContain("Founding Engineer");
    expect(candidateBody).toContain(`URL:http://localhost/conversations/${room.id}`);
    expect(candidateBody).not.toContain("engagements/");

    const staffBody = (await (await runLoader(slot.id, await staffCookie())).text()).replaceAll(
      "\r\n ",
      "",
    );
    expect(staffBody).toContain("SUMMARY:Interview: ");
    expect(staffBody).toContain(`URL:http://localhost/messages/${room.id}`);
  });

  it("ADR-0217: the candidate's DESCRIPTION carries the resolved day-of contact (slot over posting, posting when unstated, none when neither); staff never carry it", async () => {
    const { cookie, personId } = await candidateSession();
    const staff = await staffCookie();
    const own = { phone: "090-1234-5678", note: "Interviewer line" };
    const postingContact = { email: "hr@example.com" };
    const cases: Array<[Parameters<typeof seedCandidacySlot>[2], string | null]> = [
      [{ contact: own, postingContact }, "090-1234-5678 (Interviewer line)"],
      [{ postingContact }, "hr@example.com"],
      [{}, null],
    ];
    for (const [overrides, expected] of cases) {
      const { slot, jobId } = await seedCandidacySlot(personId, "confirmed", overrides);
      const candidateBody = (await (await runLoader(slot.id, cookie)).text()).replaceAll(
        "\r\n ",
        "",
      );
      const staffBody = (await (await runLoader(slot.id, staff)).text()).replaceAll("\r\n ", "");
      if (expected === null) {
        expect(candidateBody).not.toContain("day-of contact");
      } else {
        expect(candidateBody).toContain(
          `DESCRIPTION:View this confirmed schedule on matchwire.\\nTheir day-of contact: ${expected}\\nhttp://localhost/engagements/${jobId}`,
        );
      }
      expect(staffBody).not.toContain("day-of contact");
      expect(staffBody).not.toContain("090-1234-5678");
    }
  });

  it("AC9: non-confirmed, other person, other organization, nonexistent, and garbage ids are one indistinguishable 404", async () => {
    const { cookie, personId } = await candidateSession();
    const proposed = await seedCandidacySlot(personId, "proposed");
    const cancelled = await seedCandidacySlot(personId, "cancelled");
    const confirmed = await seedCandidacySlot(personId);
    const stranger = await candidateSession();

    const cases: Array<[string, string]> = [
      [proposed.slot.id, cookie],
      [cancelled.slot.id, cookie],
      [confirmed.slot.id, stranger.cookie],
      ["00000000-0000-4000-8000-00000000dead", cookie],
      ["not-a-uuid", cookie],
    ];
    for (const [slotId, sessionCookie] of cases) {
      const response = await runLoader(slotId, sessionCookie);
      expect(statusOf(response)).toBe(404);
    }
    // Other-organization staff: the org-scoped read cannot see the slot.
    const foreignStaff = await staffCookie("member", otherOrganizationId);
    expect(statusOf(await runLoader(confirmed.slot.id, foreignStaff))).toBe(404);
  });

  it("AC9: an evaluator is refused by the requireFullStaff gate (403), and unauthenticated redirects to sign-in", async () => {
    const { personId } = await candidateSession();
    const { slot } = await seedCandidacySlot(personId);
    const evaluator = await staffCookie("evaluator");
    expect(statusOf(await runLoader(slot.id, evaluator))).toBe(403);

    const anonymous = await runLoader(slot.id);
    expect(statusOf(anonymous)).toBe(302);
  });

  it("AC9: GET is the only verb — the action answers 405", async () => {
    const thrown = await (async () => {
      try {
        await (action as () => Promise<unknown>)();
      } catch (error) {
        return error;
      }
      throw new Error("expected the action to throw");
    })();
    expect(statusOf(thrown)).toBe(405);
  });
});

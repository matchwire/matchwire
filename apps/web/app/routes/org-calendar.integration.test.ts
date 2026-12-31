import { randomUUID } from "node:crypto";
import {
  addAvailabilitySlot,
  closeDb,
  createStaffInvitation,
  getDb,
  interviewSlots,
  jobs,
  jobStaffAssignments,
  organizations,
  persons,
  upsertPersonCalendarConnection,
} from "@matchwire/db";
import {
  createTestDb,
  first,
  openCandidacyForTest,
  type TestDb,
  truncateAll,
} from "@matchwire/db/testing";
import type { CandidateProfile, OrgMemberRole } from "@matchwire/schema";
import { eq } from "drizzle-orm";
import { RouterContextProvider } from "react-router";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { acceptInvitation, signInStaff } from "../auth/staff-actions.server";
import { i18nextMiddleware } from "../i18n/i18next.server";
import { addCalendarDays, zonedCalendarDate } from "../lib/zoned-time";
import { checkCalendarAvailability } from "../testing/calendar-availability";
import { action, loader } from "./org-calendar";
import { CANDIDATE_PROFILE_VERSION, JOB_POSTING_VERSION } from "@matchwire/schema";

/**
 * With a real database (ADR-0056), the staff calendar verifies that members
 * drag-register slots through the grid's posting vocabulary (`add-slots`
 * with server-side repeat expansion, `move-slot`, `delete-slot` — each
 * scoped to the session person), that the candidate-only `save-lead-time`
 * and an unknown intent answer the unknown-action 400, that
 * evaluators receive the typed 403, and that the loader carries the own/team
 * confirmed-interview reads. The choke-level visibility/window semantics are
 * pinned in `@matchwire/db`'s own suite.
 */

const resume = { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name: "Test Person" } };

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

/** Invite + accept + sign in one staff member; returns their cookie + personId. */
async function staffSession(
  role: OrgMemberRole = "member",
  name = "Staff member",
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
    name,
    password,
  });
  if (!accepted.ok) throw new Error("invitation acceptance failed");
  const signedIn = await signInStaff(new Request("http://localhost/org/signin"), {
    email,
    password,
  });
  if (!signedIn.ok) throw new Error("staff sign-in failed");
  const [person] = await t.db
    .select({ id: persons.id })
    .from(persons)
    .where(eq(persons.email, email));
  if (person === undefined) throw new Error("person missing after acceptance");
  return { cookie: cookieOf(signedIn.headers), personId: person.id };
}

async function seedConfirmedInterview(input: {
  interviewerPersonId: string;
  jobTitle: string;
  candidateName: string;
  startsAt: Date;
  status?: "proposed" | "confirmed";
}) {
  const job = first(
    await t.db
      .insert(jobs)
      .values({
        organizationId,
        title: input.jobTitle,
        posting: {
          schemaVersion: JOB_POSTING_VERSION,
          title: input.jobTitle,
          description: "Build the marketplace.",
          hiringOrganization: { name: "matchwire" },
        },
        publishedAt: new Date(),
      })
      .returning(),
  );
  await t.db.insert(jobStaffAssignments).values({
    organizationId,
    jobId: job.id,
    personId: input.interviewerPersonId,
    role: "interviewer",
  });
  const candidate = first(
    await t.db
      .insert(persons)
      .values({ name: input.candidateName, resume: resume as CandidateProfile })
      .returning(),
  );
  const applied = await openCandidacyForTest(t.db, { personId: candidate.id, jobId: job.id });
  return first(
    await t.db
      .insert(interviewSlots)
      .values({
        organizationId,
        candidacyId: applied.candidacy.id,
        startsAt: input.startsAt,
        endsAt: new Date(input.startsAt.getTime() + 3_600_000),
        status: input.status ?? "confirmed",
      })
      .returning(),
  );
}

type LoaderData = Awaited<ReturnType<typeof loader>>;

async function runLoader(cookie?: string): Promise<LoaderData> {
  const request = new Request("http://localhost/org/calendar", {
    headers: cookie === undefined ? {} : { cookie },
  });
  const context = new RouterContextProvider();
  let result: LoaderData | undefined;
  await i18nextMiddleware({ request, context, params: {} } as never, async () => {
    result = await loader({ request, context, params: {} } as unknown as Parameters<
      typeof loader
    >[0]);
    return new Response(null);
  });
  if (result === undefined) throw new Error("loader returned nothing");
  return result;
}

async function runAction(cookie: string, fields: Record<string, string>): Promise<unknown> {
  const form = new FormData();
  for (const [key, value] of Object.entries(fields)) form.set(key, value);
  const request = new Request("http://localhost/org/calendar", {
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

const statusOf = (result: unknown): number | undefined =>
  (result as { init?: { status?: number } }).init?.status;

const thrownBy = async (run: () => Promise<unknown>): Promise<unknown> =>
  run().then(
    () => undefined,
    (e: unknown) => e,
  );

const nextYear = new Date().getUTCFullYear() + 1;
const daysFromNow = (days: number) => new Date(Date.now() + days * 24 * 60 * 60 * 1000);

describe("/org/calendar", () => {
  checkCalendarAvailability(() => t, staffSession, runAction);

  it("redirects an unauthenticated visitor to /org/signin", async () => {
    const thrown = await thrownBy(() => runLoader());
    expect(thrown).toBeInstanceOf(Response);
    expect((thrown as Response).status).toBe(302);
    expect((thrown as Response).headers.get("location")).toBe(
      "/org/signin?returnTo=%2Forg%2Fcalendar",
    );
  });

  it("evaluator gets the typed requireFullStaff 403 on both loader and action", async () => {
    const { cookie } = await staffSession("evaluator");
    const thrownLoader = await thrownBy(() => runLoader(cookie));
    expect(statusOf(thrownLoader)).toBe(403);
    const thrownAction = await thrownBy(() =>
      runAction(cookie, {
        _action: "add-slots",
        date: `${nextYear}-07-16`,
        start: "10:00",
        end: "12:00",
        timeZone: "Asia/Tokyo",
      }),
    );
    expect(statusOf(thrownAction)).toBe(403);
  });

  it("admin passes the gate too (the gate subtracts the evaluator, grants nothing new)", async () => {
    const { cookie } = await staffSession("admin");
    expect((await runLoader(cookie)).slots).toHaveLength(0);
  });

  it("add-slots interprets the posted zone and lands the merged manual write; delete-slot removes it", async () => {
    const { cookie } = await staffSession();
    const added = await runAction(cookie, {
      _action: "add-slots",
      date: `${nextYear}-07-16`,
      start: "10:00",
      end: "12:00",
      timeZone: "Asia/Tokyo",
    });
    expect(added).toEqual({ ok: true, done: "add-slots", addedCount: 1 });

    const listed = await runLoader(cookie);
    expect(listed.slots).toHaveLength(1);
    const slot = listed.slots[0];
    // 10:00–12:00 JST = 01:00–03:00 UTC (the posted zone interprets the form).
    expect(slot?.startsAt.toISOString()).toBe(`${nextYear}-07-16T01:00:00.000Z`);
    expect(slot?.endsAt.toISOString()).toBe(`${nextYear}-07-16T03:00:00.000Z`);
    expect(slot?.source).toBe("manual");

    const deleted = await runAction(cookie, { _action: "delete-slot", slotId: slot?.id ?? "" });
    expect(deleted).toEqual({ ok: true, done: "delete" });
    expect((await runLoader(cookie)).slots).toHaveLength(0);
  });

  it("expands recurrence on the server and stores only expanded rows (R5)", async () => {
    const { cookie } = await staffSession();
    const anchor = `${nextYear}-07-13`; // a future anchor; weekday math is server-side
    // A malformed weekday set is the typed 400 before any write.
    const malformed = await runAction(cookie, {
      _action: "add-slots",
      date: anchor,
      start: "09:00",
      end: "10:00",
      timeZone: "Asia/Tokyo",
      repeat: "1",
      weekdays: "",
    });
    expect(statusOf(malformed)).toBe(400);

    const okAdd = await runAction(cookie, {
      _action: "add-slots",
      date: anchor,
      start: "09:00",
      end: "10:00",
      timeZone: "Asia/Tokyo",
      repeat: "1",
      weekdays: String(new Date(`${anchor}T00:00:00Z`).getUTCDay()),
      until: addCalendarDays(anchor, 14),
    });
    expect(okAdd).toEqual({ ok: true, done: "add-slots", addedCount: 3 });
    const listed = await runLoader(cookie);
    // Three discrete rows, one per weekly occurrence — nothing recurring stored.
    expect(listed.slots).toHaveLength(3);
    expect(
      new Set(listed.slots.map((row) => zonedCalendarDate(row.startsAt, "Asia/Tokyo"))),
    ).toEqual(new Set([anchor, addCalendarDays(anchor, 7), addCalendarDays(anchor, 14)]));
  });

  it("limits move-slot and delete-slot to owned rows and rejects foreign ids without writes", async () => {
    const { cookie } = await staffSession();
    const other = await staffSession("member", "Other Staff");
    const foreign = await addAvailabilitySlot(getDb(), {
      personId: other.personId,
      startsAt: new Date(`${nextYear}-07-16T01:00:00Z`),
      endsAt: new Date(`${nextYear}-07-16T03:00:00Z`),
      source: "manual",
    });

    const moved = await runAction(cookie, {
      _action: "move-slot",
      slotId: foreign.id,
      date: `${nextYear}-07-17`,
      start: "10:00",
      end: "12:00",
      timeZone: "Asia/Tokyo",
    });
    expect(statusOf(moved)).toBe(400);
    const deleted = await runAction(cookie, { _action: "delete-slot", slotId: foreign.id });
    expect(statusOf(deleted)).toBe(400);
    // The foreign row survived untouched.
    const kept = await runLoader(other.cookie);
    expect(kept.slots).toHaveLength(1);
    expect(kept.slots[0]?.startsAt.toISOString()).toBe(`${nextYear}-07-16T01:00:00.000Z`);

    // The owner CAN move their own row.
    const own = await runAction(other.cookie, {
      _action: "move-slot",
      slotId: foreign.id,
      date: `${nextYear}-07-17`,
      start: "10:00",
      end: "12:00",
      timeZone: "Asia/Tokyo",
    });
    expect(own).toEqual({ ok: true, done: "move" });
  });

  it("returns typed 400 invalid submission for save-lead-time and unknown intents", async () => {
    const { cookie } = await staffSession();
    const refused: Record<string, string>[] = [
      { _action: "save-lead-time", value: "3", unit: "day" },
      { _action: "frobnicate" },
    ];
    for (const fields of refused) {
      expect(statusOf(await runAction(cookie, fields)), fields._action).toBe(400);
    }
    expect((await runLoader(cookie)).slots).toHaveLength(0);
  });

  it("loads only personal confirmed interviews and all nonevaluator members for team view (R4/R6)", async () => {
    const { cookie, personId } = await staffSession("member", "Minoru Kotani");
    const peer = await staffSession("member", "Shinobu Yaegashi");
    const evaluator = await staffSession("evaluator", "Evaluator");

    const mine = await seedConfirmedInterview({
      interviewerPersonId: personId,
      jobTitle: "SRE",
      candidateName: "Yoshino Himuro",
      startsAt: daysFromNow(3),
    });
    const peers = await seedConfirmedInterview({
      interviewerPersonId: peer.personId,
      jobTitle: "Backend",
      candidateName: "Ritsu Shingyoji",
      startsAt: daysFromNow(4),
    });
    // Proposed never surfaces anywhere (R4).
    await seedConfirmedInterview({
      interviewerPersonId: personId,
      jobTitle: "Proposed job",
      candidateName: "Candidate",
      startsAt: daysFromNow(5),
      status: "proposed",
    });

    const listed = await runLoader(cookie);
    expect(listed.interviews.map((entry) => entry.id)).toEqual([mine.id]);
    expect(listed.interviews[0]).toMatchObject({ jobTitle: "SRE" });
    // No grant on this pair -> the handle (ADR-0200).
    expect(listed.interviews[0]?.candidateName).toMatch(/^[0-9A-Z]{4}$/);

    // Team: non-evaluator members only (the inviter holds no membership).
    expect(listed.team.members.map((member) => member.personId).sort()).toEqual(
      [personId, peer.personId].sort(),
    );
    expect(listed.team.members.some((member) => member.personId === evaluator.personId)).toBe(
      false,
    );
    expect(listed.team.interviews.map((entry) => entry.id).sort()).toEqual(
      [mine.id, peers.id].sort(),
    );
    // The team read carries confirmed interviews ONLY — nobody's availability
    // rides the loader's team payload in any shape.
    expect(JSON.stringify(listed.team)).not.toContain('"source"');
  });

  it("marks calendar unconfigured without toolbar support (R5/R8)", async () => {
    const { cookie } = await staffSession();
    const listed = await runLoader(cookie);
    expect(listed.calendar).toEqual({ configured: false, live: false, expired: false });
  });

  it("reports calendar presence without exposing token strings in loader data (R5)", async () => {
    vi.stubEnv("MW_CONNECTOR_GOOGLE_CALENDAR_CLIENT_ID", "test-calendar-client");
    vi.stubEnv("MW_CONNECTOR_GOOGLE_CALENDAR_CLIENT_SECRET", "test-calendar-secret");
    const { cookie, personId } = await staffSession();
    await upsertPersonCalendarConnection(getDb(), {
      personId,
      provider: "google_calendar",
      externalAccountId: "sub-staff",
      accountEmail: "staff@gmail.com",
      accessToken: "ya29.secret-access",
      refreshToken: "1//secret-refresh",
      accessTokenExpiresAt: new Date(Date.now() + 60 * 60 * 1000),
    });
    const listed = await runLoader(cookie);
    expect(listed.calendar).toEqual({ configured: true, live: true, expired: false });
    // The token-free projection pin: presence only, never rows.
    const serialized = JSON.stringify(listed);
    expect(serialized).not.toContain("secret-access");
    expect(serialized).not.toContain("secret-refresh");
    expect(serialized.toLowerCase()).not.toContain("token");
  });
});

import { randomUUID } from "node:crypto";
import {
  addAvailabilitySlot,
  agreements,
  cancelInterviewSlot,
  candidacies,
  closeDb,
  confirmInterviewSlot,
  contactShareRecords,
  createStaffInvitation,
  getDb,
  interviewSlots,
  jobEvaluationForms,
  jobs,
  organizations,
  persons,
  proposeInterviewSlot,
  requisitions,
  respondToInterviewSlot,
} from "@matchwire/db";
import {
  createTestDb,
  first,
  type TestDb,
  truncateAll,
  openCandidacyForTest,
  seedInterviewSlotForTest,
  futureSlotStart,
} from "@matchwire/db/testing";
import { eq } from "drizzle-orm";
import { RouterContextProvider } from "react-router";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { acceptInvitation, signInStaff } from "../auth/staff-actions.server";
import { i18nextMiddleware } from "../i18n/i18next.server";
// The action runs without an accept-language header, so the copy it names is the en catalog's.
import enCommon from "../locales/en/common.json";
import enPipeline from "../locales/en/pipeline.json";
import { action, loader } from "./pipeline-candidacy";
import {
  CANDIDATE_PROFILE_VERSION,
  JOB_POSTING_VERSION,
  zonedCalendarDate,
} from "@matchwire/schema";

/**
 * With a real database (ADR-0056), responded and non-cancelled slots are
 * annotated against the viewer's availability. Accepted and declined responses
 * may both be inside or outside; unresponded, cancelled, and availability-free
 * cases have no annotation. The annotation never blocks confirmation or cancel.
 */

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

/** Invite + accept + sign in one full staff member; returns cookie + personId. */
async function staffSession(): Promise<{ cookie: string; personId: string }> {
  const email = `staff-${randomUUID()}@example.com`;
  const password = "staff password 123";
  const created = await createStaffInvitation(
    getDb(),
    { organizationId },
    { email, role: "member", invitedByPersonId: inviterId },
  );
  const accepted = await acceptInvitation(new Request("http://localhost/org/invite"), {
    token: created.token,
    name: "Interviewer",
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

async function seedCandidacy(): Promise<{
  jobId: string;
  candidacyId: string;
  candidatePersonId: string;
}> {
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
        organizationId: organizationId,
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
  const { candidacy } = await openCandidacyForTest(t.db, { personId: candidate.id, jobId });
  return { jobId, candidacyId: candidacy.id, candidatePersonId: candidate.id };
}

type LoaderData = Awaited<ReturnType<typeof loader>>;

async function runLoader(
  cookie: string,
  params: { jobId: string; candidacyId: string },
): Promise<LoaderData> {
  const request = new Request(
    `http://localhost/jobs/${params.jobId}/pipeline/${params.candidacyId}`,
    { headers: { cookie } },
  );
  const context = new RouterContextProvider();
  let result: LoaderData | undefined;
  await i18nextMiddleware({ request, context, params } as never, async () => {
    result = await loader({ request, context, params } as unknown as Parameters<typeof loader>[0]);
    return new Response(null);
  });
  if (result === undefined) throw new Error("loader returned nothing");
  return result;
}

async function runAction(
  cookie: string,
  params: { jobId: string; candidacyId: string },
  fields: Record<string, string>,
): Promise<unknown> {
  const form = new FormData();
  for (const [key, value] of Object.entries(fields)) form.set(key, value);
  const request = new Request(
    `http://localhost/jobs/${params.jobId}/pipeline/${params.candidacyId}`,
    { method: "POST", body: form, headers: { cookie } },
  );
  const context = new RouterContextProvider();
  let result: unknown;
  await i18nextMiddleware({ request, context, params } as never, async () => {
    result = await action({ request, context, params } as unknown as Parameters<typeof action>[0]);
    return new Response(null);
  });
  return result;
}

const statusOf = (result: unknown): number | undefined =>
  (result as { init?: { status?: number } }).init?.status;
const dataOf = (result: unknown): unknown => (result as { data?: unknown }).data;
const HOUR = 3_600_000;
// A future anchor keeps every seeded instant ahead of "now".
const anchor = new Date(Date.UTC(new Date().getUTCFullYear() + 1, 6, 16, 1));
const hoursFromAnchor = (hours: number) => new Date(anchor.getTime() + hours * HOUR);

async function slotRows(candidacyId: string): Promise<{ startsAt: Date; endsAt: Date | null }[]> {
  return await t.db
    .select({ startsAt: interviewSlots.startsAt, endsAt: interviewSlots.endsAt })
    .from(interviewSlots)
    .where(eq(interviewSlots.candidacyId, candidacyId));
}

// The proposal's calendar day, a week ahead of the run (ADR-0140): the choke
// refuses a start at or before now, so a fixed date here would expire.
const slotDate = futureSlotStart(7).toISOString().slice(0, 10);
/** `instant` read on the wall clock of `timeZone`, as "YYYY-MM-DD HH:mm". */
function wallClockOf(instant: Date, timeZone: string): string {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-CA", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    })
      .formatToParts(instant)
      .map((part) => [part.type, part.value]),
  );
  return `${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute}`;
}

describe("interpreting propose-slot in the submitted time zone", () => {
  it("stores the correct instant when the user and server time zones differ", async () => {
    const staff = await staffSession();
    const seeded = await seedCandidacy();
    // The stored instants read back as the posted wall times IN Los Angeles,
    // whatever the server's zone (and whichever side of DST the run falls).
    const result = await runAction(staff.cookie, seeded, {
      _action: "propose-slot",
      date: slotDate,
      start: "09:00",
      end: "10:30",
      timeZone: "America/Los_Angeles",
    });
    expect(result).toEqual({ ok: true, intent: "propose-slot" });
    const rows = await slotRows(seeded.candidacyId);
    expect(rows).toHaveLength(1);
    expect(wallClockOf(first(rows).startsAt, "America/Los_Angeles")).toBe(`${slotDate} 09:00`);
    expect(wallClockOf(first(rows).endsAt as Date, "America/Los_Angeles")).toBe(
      `${slotDate} 10:30`,
    );
    expect(wallClockOf(first(rows).startsAt, "UTC")).not.toBe(`${slotDate} 09:00`);
  });

  it("interprets start in the user zone and sets endsAt to null without an end time", async () => {
    const staff = await staffSession();
    const seeded = await seedCandidacy();
    const result = await runAction(staff.cookie, seeded, {
      _action: "propose-slot",
      date: slotDate,
      start: "09:00",
      timeZone: "Asia/Tokyo",
    });
    expect(result).toEqual({ ok: true, intent: "propose-slot" });
    const rows = await slotRows(seeded.candidacyId);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.startsAt.toISOString()).toBe(`${slotDate}T00:00:00.000Z`);
    expect(rows[0]?.endsAt).toBeNull();
  });

  it("rejects end times at or before the start with 400 without writing", async () => {
    const staff = await staffSession();
    const seeded = await seedCandidacy();
    const result = (await runAction(staff.cookie, seeded, {
      _action: "propose-slot",
      date: slotDate,
      start: "10:00",
      end: "10:00",
      timeZone: "Asia/Tokyo",
    })) as { init?: { status?: number } };
    expect(result.init?.status).toBe(400);
    expect(await slotRows(seeded.candidacyId)).toHaveLength(0);
  });

  it("rejects missing values, invalid dates and non-IANA zones with 400 without writing", async () => {
    const staff = await staffSession();
    const seeded = await seedCandidacy();
    const bad: Record<string, string>[] = [
      { _action: "propose-slot", start: "10:00", timeZone: "Asia/Tokyo" },
      { _action: "propose-slot", date: slotDate, timeZone: "Asia/Tokyo" },
      { _action: "propose-slot", date: "08/01/2026", start: "10:00", timeZone: "Asia/Tokyo" },
      { _action: "propose-slot", date: slotDate, start: "25:00", timeZone: "Asia/Tokyo" },
      // Reject impossible dates before Date.UTC can roll them into another month.
      { _action: "propose-slot", date: "2026-02-31", start: "10:00", timeZone: "Asia/Tokyo" },
      // Abbreviations such as JST are not valid IANA zones.
      { _action: "propose-slot", date: slotDate, start: "10:00", timeZone: "JST" },
      {
        _action: "propose-slot",
        date: slotDate,
        start: "10:00",
        end: "9pm",
        timeZone: "Asia/Tokyo",
      },
    ];
    for (const fields of bad) {
      const result = (await runAction(staff.cookie, seeded, fields)) as {
        init?: { status?: number };
      };
      expect(result.init?.status).toBe(400);
    }
    expect(await slotRows(seeded.candidacyId)).toHaveLength(0);
  });

  it("maps empty date and start errors to their respective fields", async () => {
    const staff = await staffSession();
    const seeded = await seedCandidacy();
    const noDate = (await runAction(staff.cookie, seeded, {
      _action: "propose-slot",
      start: "10:00",
      timeZone: "Asia/Tokyo",
    })) as { data?: unknown };
    expect(noDate.data).toEqual({ error: enPipeline.candidacy.startsAtRequired, field: "date" });
    const noStart = (await runAction(staff.cookie, seeded, {
      _action: "propose-slot",
      date: slotDate,
      timeZone: "Asia/Tokyo",
    })) as { data?: unknown };
    expect(noStart.data).toEqual({ error: enPipeline.candidacy.startsAtRequired, field: "start" });
    expect(await slotRows(seeded.candidacyId)).toHaveLength(0);
  });
});

describe("rejecting proposed slots at or before now on the date field", () => {
  // The action answers in the request's locale — none negotiated here, so en.
  const refusal = { error: enPipeline.candidacy.slotInPast, field: "date" };

  it("returns a date-specific 400 for past dates without adding a slot", async () => {
    const staff = await staffSession();
    const seeded = await seedCandidacy();
    const result = await runAction(staff.cookie, seeded, {
      _action: "propose-slot",
      date: "2020-01-01",
      start: "10:00",
      timeZone: "Asia/Tokyo",
    });
    expect(statusOf(result)).toBe(400);
    expect(dataOf(result)).toEqual(refusal);
    expect(await slotRows(seeded.candidacyId)).toHaveLength(0);
  });

  it("uses local date boundaries to reject midnight today in UTC+14 and allow midnight tomorrow in UTC-11", async () => {
    const staff = await staffSession();
    const seeded = await seedCandidacy();
    // Both calendar days are read in the posted zone off the run's clock (ADR-0140).
    const kiritimatiToday = zonedCalendarDate(new Date(), "Pacific/Kiritimati");
    const refused = await runAction(staff.cookie, seeded, {
      _action: "propose-slot",
      date: kiritimatiToday,
      start: "00:00",
      timeZone: "Pacific/Kiritimati",
    });
    expect(statusOf(refused)).toBe(400);
    expect(dataOf(refused)).toEqual(refusal);
    expect(await slotRows(seeded.candidacyId)).toHaveLength(0);

    // The westmost catalog zone (UTC-11, no DST): `Etc/GMT+12` is not an
    // Intl.supportedValuesOf member, so the schema refuses it.
    const pagoPagoTomorrow = zonedCalendarDate(
      new Date(Date.now() + 86_400_000),
      "Pacific/Pago_Pago",
    );
    const accepted = await runAction(staff.cookie, seeded, {
      _action: "propose-slot",
      date: pagoPagoTomorrow,
      start: "00:00",
      timeZone: "Pacific/Pago_Pago",
    });
    expect(accepted).toEqual({ ok: true, intent: "propose-slot" });
    const rows = await slotRows(seeded.candidacyId);
    expect(rows).toHaveLength(1);
    expect(first(rows).startsAt.getTime()).toBeGreaterThan(Date.now());
    expect(first(rows).startsAt.toISOString()).toBe(`${pagoPagoTomorrow}T11:00:00.000Z`);
  });
});

describe("same-day contact details for propose-slot (ADR-0217, D-044)", () => {
  const base = {
    _action: "propose-slot",
    date: slotDate,
    start: "09:00",
    timeZone: "Asia/Tokyo",
  };
  const contactOf = async (candidacyId: string) =>
    (
      await t.db
        .select({ contact: interviewSlots.contact })
        .from(interviewSlots)
        .where(eq(interviewSlots.candidacyId, candidacyId))
    ).map((row) => row.contact);

  it("submits null contact for three blank fields and only a trimmed phone when provided alone", async () => {
    const staff = await staffSession();
    const seeded = await seedCandidacy();
    expect(
      await runAction(staff.cookie, seeded, { ...base, contactPhone: "", contactEmail: "  " }),
    ).toEqual({ ok: true, intent: "propose-slot" });
    expect(
      await runAction(staff.cookie, seeded, {
        ...base,
        start: "10:00",
        contactPhone: " 090-1234-5678 ",
        contactNote: "",
      }),
    ).toEqual({ ok: true, intent: "propose-slot" });
    expect(await contactOf(seeded.candidacyId)).toEqual([null, { phone: "090-1234-5678" }]);
  });

  it("rejects notes alone with contactChannelRequired and invalid or long values with contactInvalid without writing", async () => {
    const staff = await staffSession();
    const seeded = await seedCandidacy();
    const noteOnly = await runAction(staff.cookie, seeded, { ...base, contactNote: "Interviewer" });
    expect((noteOnly as { init?: { status?: number } }).init?.status).toBe(400);
    expect((noteOnly as { data?: unknown }).data).toEqual({
      error: enPipeline.candidacy.contactChannelRequired,
    });
    const invalidFields: Record<string, string>[] = [
      { contactEmail: "not-an-address" },
      { contactPhone: "090-ABCD-5678" },
      { contactPhone: "1".repeat(33) },
    ];
    for (const fields of invalidFields) {
      const invalid = await runAction(staff.cookie, seeded, { ...base, ...fields });
      expect((invalid as { init?: { status?: number } }).init?.status).toBe(400);
      expect((invalid as { data?: unknown }).data).toEqual({
        error: enPipeline.candidacy.contactInvalid,
      });
    }
    expect(await slotRows(seeded.candidacyId)).toHaveLength(0);
  });
});

describe("combining shared candidate contacts", () => {
  it("combines ledger rows with current user values for display and returns null without a record", async () => {
    const staff = await staffSession();
    const seeded = await seedCandidacy();
    const person = first(
      await getDb()
        .update(persons)
        .set({
          email: "hanako@example.com",
          phone: "+818012345678",
          phoneContactUse: true,
        })
        .where(eq(persons.id, seeded.candidatePersonId))
        .returning({ subjectToken: persons.subjectToken }),
    );
    const params = { jobId: seeded.jobId, candidacyId: seeded.candidacyId };
    expect((await runLoader(staff.cookie, params)).view.sharedContacts).toBeNull();

    // Planted directly — the route test sits outside the writer sweep.
    const plant = (subject: "email" | "phone") =>
      getDb().insert(contactShareRecords).values({
        provenance: "provided",
        occurredAt: new Date(),
        personToken: person.subjectToken,
        granteeOrganizationId: organizationId,
        subject,
        grantTrigger: "request",
      });
    await plant("email");
    expect((await runLoader(staff.cookie, params)).view.sharedContacts).toEqual({
      email: "hanako@example.com",
    });
    await plant("phone");
    expect((await runLoader(staff.cookie, params)).view.sharedContacts).toEqual({
      email: "hanako@example.com",
      phone: "+81 8012345678",
    });
  });
});

describe("comparison notes on /jobs/:jobId/pipeline/:candidacyId", () => {
  it("annotates responded slots against the VIEWER's availability — inside true / outside false; unresponded and cancelled never", async () => {
    const staff = await staffSession();
    const seeded = await seedCandidacy();
    const context = { organizationId };
    // Viewer's availability: anchor – anchor+3h.
    await addAvailabilitySlot(getDb(), {
      personId: staff.personId,
      startsAt: hoursFromAnchor(0),
      endsAt: hoursFromAnchor(3),
      source: "manual",
    });
    // Inside + accepted → true.
    const inside = await proposeInterviewSlot(getDb(), context, {
      candidacyId: seeded.candidacyId,
      startsAt: hoursFromAnchor(1),
      endsAt: hoursFromAnchor(2),
    });
    await respondToInterviewSlot(getDb(), {
      personId: seeded.candidatePersonId,
      slotId: inside.id,
      response: "accepted",
    });
    // A declined outside slot still annotates because this is fact display.
    const outside = await proposeInterviewSlot(getDb(), context, {
      candidacyId: seeded.candidacyId,
      startsAt: hoursFromAnchor(30),
      endsAt: hoursFromAnchor(31),
    });
    await respondToInterviewSlot(getDb(), {
      personId: seeded.candidatePersonId,
      slotId: outside.id,
      response: "declined",
    });
    // Unresponded → never annotated.
    const unresponded = await proposeInterviewSlot(getDb(), context, {
      candidacyId: seeded.candidacyId,
      startsAt: hoursFromAnchor(50),
      endsAt: hoursFromAnchor(51),
    });
    // Responded but cancelled → never annotated.
    const cancelled = await proposeInterviewSlot(getDb(), context, {
      candidacyId: seeded.candidacyId,
      startsAt: hoursFromAnchor(1),
      endsAt: hoursFromAnchor(2),
    });
    await respondToInterviewSlot(getDb(), {
      personId: seeded.candidatePersonId,
      slotId: cancelled.id,
      response: "accepted",
    });
    await cancelInterviewSlot(getDb(), context, { slotId: cancelled.id });

    const data = await runLoader(staff.cookie, seeded);
    expect(data.availabilityFit).toEqual({ [inside.id]: true, [outside.id]: false });
    expect(data.availabilityFit[unresponded.id]).toBeUndefined();
    expect(data.availabilityFit[cancelled.id]).toBeUndefined();
  });

  it("a viewer with ZERO availability slots gets NO annotation (absence is degradation)", async () => {
    const staff = await staffSession();
    const seeded = await seedCandidacy();
    const slot = await proposeInterviewSlot(
      getDb(),
      { organizationId },
      { candidacyId: seeded.candidacyId, startsAt: hoursFromAnchor(1), endsAt: hoursFromAnchor(2) },
    );
    await respondToInterviewSlot(getDb(), {
      personId: seeded.candidatePersonId,
      slotId: slot.id,
      response: "accepted",
    });
    const data = await runLoader(staff.cookie, seeded);
    expect(data.availabilityFit).toEqual({});
  });

  it("confirm/cancel behavior is UNCHANGED — an out-of-availability accepted slot still confirms", async () => {
    const staff = await staffSession();
    const seeded = await seedCandidacy();
    const context = { organizationId };
    await addAvailabilitySlot(getDb(), {
      personId: staff.personId,
      startsAt: hoursFromAnchor(0),
      endsAt: hoursFromAnchor(3),
      source: "manual",
    });
    // The proposal sits OUTSIDE the viewer's availability, candidate accepted.
    const slot = await proposeInterviewSlot(getDb(), context, {
      candidacyId: seeded.candidacyId,
      startsAt: hoursFromAnchor(30),
      endsAt: hoursFromAnchor(31),
    });
    await respondToInterviewSlot(getDb(), {
      personId: seeded.candidatePersonId,
      slotId: slot.id,
      response: "accepted",
    });
    expect((await runLoader(staff.cookie, seeded)).availabilityFit).toEqual({
      [slot.id]: false,
    });

    // Availability mismatch is advisory; the human may still confirm the slot.
    const confirmed = await runAction(staff.cookie, seeded, {
      _action: "confirm-slot",
      slotId: slot.id,
    });
    expect(confirmed).toEqual({ ok: true, intent: "confirm-slot" });

    const cancelledResult = await runAction(staff.cookie, seeded, {
      _action: "cancel-slot",
      slotId: slot.id,
    });
    expect(cancelledResult).toEqual({ ok: true, intent: "cancel-slot", interview: true });
  });
});

describe("confirmed slots after start time", () => {
  it("marks started slots individually and rejects cancellation after start with 400 without writing", async () => {
    const staff = await staffSession();
    const seeded = await seedCandidacy();
    const context = { organizationId };
    const started = await seedInterviewSlotForTest(getDb(), context, {
      candidacyId: seeded.candidacyId,
      startsAt: new Date(Date.now() - 24 * HOUR),
    });
    await confirmInterviewSlot(getDb(), context, {
      slotId: started.id,
      actorPersonId: staff.personId,
    });
    const upcoming = await proposeInterviewSlot(getDb(), context, {
      candidacyId: seeded.candidacyId,
      startsAt: hoursFromAnchor(48),
    });

    const { view } = await runLoader(staff.cookie, seeded);
    expect(view.detail.slots.find((slot) => slot.id === started.id)?.started).toBe(true);
    expect(view.detail.slots.find((slot) => slot.id === upcoming.id)?.started).toBe(false);

    // The choke refuses the cancel the page no longer offers; the action
    // reads the refusal as the one sentence, and the slot is untouched.
    const refused = (await runAction(staff.cookie, seeded, {
      _action: "cancel-slot",
      slotId: started.id,
    })) as { data?: { error?: string }; init?: { status?: number } };
    expect(refused.init?.status).toBe(400);
    expect(refused.data?.error).toBe(enPipeline.refusal.interview_started);
    expect(
      first(await t.db.select().from(interviewSlots).where(eq(interviewSlots.id, started.id)))
        .status,
    ).toBe("confirmed");
  });
});

describe("register-hire start date format", () => {
  it("returns startDateRequired on startDate for empty, invalid or non-YYYY-MM-DD dates but not valid ones (D-227)", async () => {
    const staff = await staffSession();
    const seeded = await seedCandidacy();
    const refused = [
      "",
      "   ",
      "2026/09/01",
      "2026-9-1",
      "2026-09-01T00:00",
      " 2026-09-01",
      "2026-13-01",
      "2026-02-30",
    ];
    for (const startDate of refused) {
      const result = await runAction(staff.cookie, seeded, { _action: "register-hire", startDate });
      expect((result as { init?: { status?: number } }).init?.status, startDate).toBe(400);
      expect((result as { data?: unknown }).data, startDate).toEqual({
        error: enPipeline.candidacy.startDateRequired,
        field: "startDate",
      });
    }
    const missing = await runAction(staff.cookie, seeded, { _action: "register-hire" });
    expect((missing as { data?: unknown }).data).toEqual({
      error: enPipeline.candidacy.startDateRequired,
      field: "startDate",
    });
    const wellFormed = await runAction(staff.cookie, seeded, {
      _action: "register-hire",
      startDate: "2026-09-01",
    });
    expect((wellFormed as { data?: unknown }).data).not.toEqual({
      error: enPipeline.candidacy.startDateRequired,
    });
  });
});

describe("ending a prior employment at the route boundary", () => {
  it("refuses a partial, empty or misplaced set of fields and never reads it as an ordinary hire", async () => {
    const staff = await staffSession();
    const seeded = await seedCandidacy();
    const hire = { _action: "register-hire", startDate: "2026-09-01" };
    const end = { id: seeded.candidacyId, reason: "resignation", endDate: "2026-08-31" };
    for (const fields of [
      { ...hire, id: end.id },
      { ...hire, id: "", reason: "", endDate: "" },
      { ...hire, ...end, endDate: hire.startDate },
      { ...end, _action: "transition", to: "offered" },
    ]) {
      const result = await runAction(staff.cookie, seeded, fields);
      expect((result as { init?: { status?: number } }).init?.status).toBe(400);
      expect((result as { data?: unknown }).data).toEqual({
        error: enCommon.error.invalidSubmission,
      });
    }
  });
});

describe("required screening answers at the route boundary", () => {
  it("rejects both job room transition actions with 400 for jobs with required document criteria", async () => {
    const staff = await staffSession();
    const seeded = await seedCandidacy();
    await t.db.insert(jobEvaluationForms).values({
      jobId: seeded.jobId,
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

    // Neither screening outcome accepts criterion answers here. The shared guard returns 400.
    const passed = (await runAction(staff.cookie, seeded, {
      _action: "transition",
      to: "screening_passed",
    })) as { data?: { error?: string }; init?: { status?: number } };
    expect(passed.init?.status).toBe(400);
    // The refusal surfaces the pipeline:refusal.required_unanswered copy
    // (the harness locale is en; ja mirrors it in the catalog).
    expect(passed.data?.error).toContain("required aspects");
    const declined = (await runAction(staff.cookie, seeded, {
      _action: "transition",
      to: "declined",
      declineKind: "requirements_unmet",
    })) as { init?: { status?: number } };
    expect(declined.init?.status).toBe(400);
  });
});

describe("candidacies for agreed terms", () => {
  it("returns 404 for agreement candidacies on job pipeline details and opens job candidacies", async () => {
    const { cookie } = await staffSession();
    const seeded = await seedCandidacy();
    const agreement = first(
      await t.db
        .insert(agreements)
        .values({
          organizationId,
          personId: seeded.candidatePersonId,
          // A proposal-born record stands without a chat.
          origin: "proposal",
          recordedAt: new Date(),
          answer: "proceed",
          answeredAt: new Date(),
        })
        .returning(),
    );
    const seat = first(
      await t.db
        .insert(requisitions)
        .values({ organizationId, jobId: null, agreementId: agreement.id })
        .returning(),
    );
    const now = new Date();
    const record = first(
      await t.db
        .insert(candidacies)
        .values({
          organizationId,
          requisitionId: seat.id,
          personId: seeded.candidatePersonId,
          state: "applied",
          appliedAt: now,
          stateChangedAt: now,
        })
        .returning(),
    );
    const thrown = await runLoader(cookie, { jobId: seeded.jobId, candidacyId: record.id }).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect((thrown as { init?: { status?: number } }).init?.status).toBe(404);
    const opened = await runLoader(cookie, {
      jobId: seeded.jobId,
      candidacyId: seeded.candidacyId,
    });
    expect(opened.view.detail.jobId).toBe(seeded.jobId);
  });
});

describe("overlapping availability in slot proposals", () => {
  it("limits slotProposal to three keys, excludes nonoverlapping candidate intervals and returns null basis without recruiter availability", async () => {
    const staff = await staffSession();
    const seeded = await seedCandidacy();
    // Inside the overlap's window: two days out, past the candidate's default
    // one-day boundary and well within the fourteen days after it.
    const base = new Date(Math.ceil(Date.now() / HOUR) * HOUR + 48 * HOUR);
    const at = (hours: number) => new Date(base.getTime() + hours * HOUR);
    // The candidate: a morning the viewer shares, and an evening nobody does.
    await addAvailabilitySlot(getDb(), {
      personId: seeded.candidatePersonId,
      startsAt: at(0),
      endsAt: at(4),
      source: "manual",
    });
    const evening = await addAvailabilitySlot(getDb(), {
      personId: seeded.candidatePersonId,
      startsAt: at(10),
      endsAt: at(12),
      source: "manual",
    });
    const bare = await runLoader(staff.cookie, seeded);
    expect(bare.slotProposal).toEqual({ basis: null, basisNames: [], overlap: [] });
    expect(JSON.stringify(bare)).not.toContain(evening.startsAt.toISOString());

    await addAvailabilitySlot(getDb(), {
      personId: staff.personId,
      startsAt: at(2),
      endsAt: at(6),
      source: "manual",
    });
    const data = await runLoader(staff.cookie, seeded);
    expect(Object.keys(data).sort()).toEqual([
      "availabilityFit",
      "metaTitle",
      "slotProposal",
      "timeZone",
      "view",
    ]);
    expect(Object.keys(data.slotProposal).sort()).toEqual(["basis", "basisNames", "overlap"]);
    expect(data.slotProposal).toEqual({
      basis: "viewer",
      basisNames: [],
      overlap: [{ startsAt: at(2).toISOString(), endsAt: at(4).toISOString() }],
    });
    const wire = JSON.stringify(data);
    expect(wire).not.toContain(evening.startsAt.toISOString());
    expect(wire).not.toContain(evening.id);
  });
});

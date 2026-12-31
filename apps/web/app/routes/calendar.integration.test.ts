import { randomUUID } from "node:crypto";
import {
  addAvailabilitySlot,
  availabilitySlots,
  closeDb,
  getDb,
  interviewSlots,
  jobs,
  organizations,
  persons,
} from "@matchwire/db";
import {
  createTestDb,
  first,
  openCandidacyForTest,
  type TestDb,
  truncateAll,
} from "@matchwire/db/testing";
import { eq } from "drizzle-orm";
import { RouterContextProvider } from "react-router";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { signUpCandidate } from "../auth/candidate-actions.server";
import { i18nextMiddleware } from "../i18n/i18next.server";
import { checkCalendarAvailability } from "../testing/calendar-availability";
import { action, loader } from "./calendar";
import { JOB_POSTING_VERSION } from "@matchwire/schema";

/**
 * With a real database (ADR-0056), the availability route verifies that the
 * add-slots intent expands a weekly repeat SERVER-side into real instants
 * (zone-interpreted, anchor weekday force-unioned, until clamped), that invalid
 * input 400s BEFORE any write, that save-lead-time lands in the `persons`
 * pair, that the add answer carries the merged write's own count, and that
 * the loader carries the person's own interview slots (display-only
 * projection). The merged write's levelling and its zero-write no-op are
 * `packages/db`'s availability-slots integration tests.
 */

let t: TestDb;
let previousUrl: string | undefined;
let organizationId: string;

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
    await t.db.insert(organizations).values({ name: "organization A" }).returning(),
  ).id;
});

function cookieOf(headers: Headers): string {
  return headers
    .getSetCookie()
    .map((line) => line.split(";")[0])
    .join("; ");
}

/** Sign up one candidate; returns their session cookie and personId. */
async function candidateSession(): Promise<{ cookie: string; personId: string }> {
  const email = `cand-${randomUUID()}@example.com`;
  const result = await signUpCandidate(new Request("http://localhost/signin"), {
    email,
    password: "correct horse battery",
  });
  if (!result.ok) throw new Error("candidate sign-up failed");
  const [person] = await t.db
    .select({ id: persons.id })
    .from(persons)
    .where(eq(persons.email, email));
  if (person === undefined) throw new Error("person missing after sign-up");
  return { cookie: cookieOf(result.headers), personId: person.id };
}

type LoaderData = Awaited<ReturnType<typeof loader>>;

async function runLoader(cookie?: string): Promise<LoaderData> {
  const request = new Request("http://localhost/availability", {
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
  const request = new Request("http://localhost/availability", {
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

const nextYear = new Date().getUTCFullYear() + 1;

async function slotRowCount(personId: string): Promise<number> {
  const rows = await t.db
    .select({ id: availabilitySlots.id })
    .from(availabilitySlots)
    .where(eq(availabilitySlots.personId, personId));
  return rows.length;
}

describe("/availability", () => {
  checkCalendarAvailability(() => t, candidateSession, runAction);

  it("redirects an unauthenticated visitor to /signin", async () => {
    const thrown = await runLoader().then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(thrown).toBeInstanceOf(Response);
    expect((thrown as Response).status).toBe(302);
    expect((thrown as Response).headers.get("location")).toBe("/signin?returnTo=%2Favailability");
  });

  it("add-slots (single) → listed with zone-interpreted instants; delete-slot → gone", async () => {
    const { cookie } = await candidateSession();
    const added = await runAction(cookie, {
      _action: "add-slots",
      date: `${nextYear}-07-16`,
      start: "19:00",
      end: "21:00",
      timeZone: "Asia/Tokyo",
    });
    expect(added).toEqual({ ok: true, done: "add-slots", addedCount: 1 });

    const listed = await runLoader(cookie);
    expect(listed.slots).toHaveLength(1);
    const slot = listed.slots[0];
    // 19:00–21:00 JST = 10:00–12:00 UTC (the posted zone interprets the form).
    expect(slot?.startsAt.toISOString()).toBe(`${nextYear}-07-16T10:00:00.000Z`);
    expect(slot?.endsAt.toISOString()).toBe(`${nextYear}-07-16T12:00:00.000Z`);
    expect(slot?.source).toBe("manual");

    const deleted = await runAction(cookie, {
      _action: "delete-slot",
      slotId: slot?.id ?? "",
    });
    expect(deleted).toEqual({ ok: true, done: "delete" });
    expect((await runLoader(cookie)).slots).toHaveLength(0);
  });

  it("add-slots with repeat expands server-side: selected weekdays × until, anchor weekday force-unioned", async () => {
    const { cookie } = await candidateSession();
    // A fixed month/day whose weekday is derived, never assumed.
    const anchor = `${nextYear}-07-16`;
    const anchorWeekday = new Date(`${anchor}T00:00:00Z`).getUTCDay();
    // Post weekdays WITHOUT the anchor: the server must union it back in.
    const otherDay = (anchorWeekday + 2) % 7;
    const added = await runAction(cookie, {
      _action: "add-slots",
      date: anchor,
      start: "19:00",
      end: "20:00",
      timeZone: "Asia/Tokyo",
      repeat: "1",
      weekdays: String(otherDay),
      until: `${nextYear}-07-29`, // anchor + 13 days → 2 anchors + 2 others
    });
    expect(added).toEqual({ ok: true, done: "add-slots", addedCount: 4 });

    const listed = await runLoader(cookie);
    expect(listed.slots).toHaveLength(4);
    for (const slot of listed.slots) {
      // Every occurrence is a real JST-19:00 instant (10:00Z) — DST-free zone.
      expect(slot.startsAt.toISOString()).toMatch(/T10:00:00\.000Z$/);
      // JST 19:00 = 10:00Z the same calendar day, so the UTC weekday IS the
      // occurrence day's weekday.
      expect([anchorWeekday, otherDay]).toContain(slot.startsAt.getUTCDay());
    }
  });

  it("add-slots clamps until to anchor+84 days (the 12-week ceiling)", async () => {
    const { cookie, personId } = await candidateSession();
    const anchor = `${nextYear}-01-04`;
    const anchorWeekday = new Date(`${anchor}T00:00:00Z`).getUTCDay();
    const added = (await runAction(cookie, {
      _action: "add-slots",
      date: anchor,
      start: "10:00",
      end: "11:00",
      timeZone: "UTC",
      repeat: "1",
      weekdays: String(anchorWeekday),
      until: `${nextYear}-12-31`, // far beyond the ceiling — clamps, never refuses
    })) as { addedCount?: number };
    // Weekly on one weekday over 84 inclusive days = 13 occurrences.
    expect(added.addedCount).toBe(13);
    expect(await slotRowCount(personId)).toBe(13);
  });

  it("a wholly-covered addition answers addedCount 0 (the toast's input), not the posted count", async () => {
    const { cookie } = await candidateSession();
    await runAction(cookie, {
      _action: "add-slots",
      date: `${nextYear}-07-16`,
      start: "19:00",
      end: "21:00",
      timeZone: "Asia/Tokyo",
    });
    const covered = await runAction(cookie, {
      _action: "add-slots",
      date: `${nextYear}-07-16`,
      start: "19:30",
      end: "20:30",
      timeZone: "Asia/Tokyo",
    });
    expect(covered).toEqual({ ok: true, done: "add-slots", addedCount: 0 });
  });

  it("invalid input 400s BEFORE any write (bad date, bad times, reversed interval, bad weekday set)", async () => {
    const { cookie, personId } = await candidateSession();
    const base = {
      _action: "add-slots",
      date: `${nextYear}-07-16`,
      start: "19:00",
      end: "21:00",
      timeZone: "Asia/Tokyo",
    };
    for (const fields of [
      { ...base, date: `${nextYear}-02-31` }, // impossible calendar day
      { ...base, start: "25:00" },
      { ...base, timeZone: "JST" },
      { ...base, repeat: "1", weekdays: "7", until: `${nextYear}-08-01` },
      { ...base, repeat: "1", weekdays: "1", until: "not-a-date" },
    ]) {
      const result = await runAction(cookie, fields as Record<string, string>);
      expect(statusOf(result)).toBe(400);
    }
    // A reversed interval refuses at the choke (typed) — still a 400, zero writes.
    const reversed = await runAction(cookie, { ...base, start: "21:00", end: "19:00" });
    expect(statusOf(reversed)).toBe(400);
    expect(await slotRowCount(personId)).toBe(0);
  });

  it("save-lead-time lands in the persons pair; malformed pairs 400 without writing", async () => {
    const { cookie, personId } = await candidateSession();
    const saved = await runAction(cookie, {
      _action: "save-lead-time",
      value: "36",
      unit: "hour",
    });
    expect(saved).toEqual({ ok: true, done: "save-lead-time" });
    const [row] = await t.db
      .select({ value: persons.interviewLeadTimeValue, unit: persons.interviewLeadTimeUnit })
      .from(persons)
      .where(eq(persons.id, personId));
    expect(row).toEqual({ value: 36, unit: "hour" });
    expect((await runLoader(cookie)).leadTime).toEqual({ value: 36, unit: "hour" });

    for (const fields of [
      { _action: "save-lead-time", value: "15", unit: "day" },
      { _action: "save-lead-time", value: "-1", unit: "hour" },
      { _action: "save-lead-time", value: "1", unit: "week" },
    ]) {
      expect(statusOf(await runAction(cookie, fields))).toBe(400);
    }
    const [after] = await t.db
      .select({ value: persons.interviewLeadTimeValue })
      .from(persons)
      .where(eq(persons.id, personId));
    expect(after?.value).toBe(36);
  });

  it("the loader carries the person's own interview slots — minimal display projection", async () => {
    const { cookie, personId } = await candidateSession();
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
          publishedAt: new Date(),
        })
        .returning(),
    );
    const applied = await openCandidacyForTest(t.db, { personId, jobId: job.id });
    const startsAt = new Date(Date.now() + 5 * 24 * 3_600_000);
    const seeded = first(
      await t.db
        .insert(interviewSlots)
        .values({
          organizationId,
          candidacyId: applied.candidacy.id,
          startsAt,
          endsAt: new Date(startsAt.getTime() + 3_600_000),
          status: "proposed",
        })
        .returning(),
    );

    const listed = await runLoader(cookie);
    expect(listed.interviews).toHaveLength(1);
    expect(listed.interviews[0]).toEqual({
      id: seeded.id,
      startsAt: seeded.startsAt,
      endsAt: seeded.endsAt,
      status: "proposed",
      roomHref: `/engagements/${job.id}`,
    });
  });

  it("move-slot replaces the interval (zone-interpreted) and merges with neighbors", async () => {
    const { cookie, personId } = await candidateSession();
    await runAction(cookie, {
      _action: "add-slots",
      date: `${nextYear}-07-16`,
      start: "19:00",
      end: "20:00",
      timeZone: "Asia/Tokyo",
    });
    await runAction(cookie, {
      _action: "add-slots",
      date: `${nextYear}-07-16`,
      start: "21:00",
      end: "22:00",
      timeZone: "Asia/Tokyo",
    });
    const listed = await runLoader(cookie);
    const moving = listed.slots[0];
    // Move 19:00–20:00 → 20:00–21:00 JST: it now touches the 21:00 row — one union row.
    const moved = await runAction(cookie, {
      _action: "move-slot",
      slotId: moving?.id ?? "",
      date: `${nextYear}-07-16`,
      start: "20:00",
      end: "21:00",
      timeZone: "Asia/Tokyo",
    });
    expect(moved).toEqual({ ok: true, done: "move" });
    const after = await runLoader(cookie);
    expect(after.slots).toHaveLength(1);
    expect(after.slots[0]?.startsAt.toISOString()).toBe(`${nextYear}-07-16T11:00:00.000Z`);
    expect(after.slots[0]?.endsAt.toISOString()).toBe(`${nextYear}-07-16T13:00:00.000Z`);
    expect(await slotRowCount(personId)).toBe(1);

    // A reversed interval and a foreign slot refuse with 400 and zero writes.
    expect(
      statusOf(
        await runAction(cookie, {
          _action: "move-slot",
          slotId: after.slots[0]?.id ?? "",
          date: `${nextYear}-07-16`,
          start: "21:00",
          end: "20:00",
          timeZone: "Asia/Tokyo",
        }),
      ),
    ).toBe(400);
    const stranger = await candidateSession();
    expect(
      statusOf(
        await runAction(stranger.cookie, {
          _action: "move-slot",
          slotId: after.slots[0]?.id ?? "",
          date: `${nextYear}-07-16`,
          start: "10:00",
          end: "11:00",
          timeZone: "Asia/Tokyo",
        }),
      ),
    ).toBe(400);
    expect(await slotRowCount(personId)).toBe(1);
  });

  it("unknown intents and a foreign slot delete refuse without writes", async () => {
    const { cookie } = await candidateSession();
    expect(statusOf(await runAction(cookie, { _action: "copy-week" }))).toBe(400);
    expect(statusOf(await runAction(cookie, { _action: "save-time-zone" }))).toBe(400);

    const stranger = await candidateSession();
    const foreign = await addAvailabilitySlot(getDb(), {
      personId: stranger.personId,
      startsAt: new Date(Date.now() + 24 * 3_600_000),
      endsAt: new Date(Date.now() + 26 * 3_600_000),
      source: "manual",
    });
    const result = await runAction(cookie, { _action: "delete-slot", slotId: foreign.id });
    expect(statusOf(result)).toBe(400);
    expect(await slotRowCount(stranger.personId)).toBe(1);
  });
});

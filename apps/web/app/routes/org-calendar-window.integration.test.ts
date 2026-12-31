import { randomUUID } from "node:crypto";
import {
  addAvailabilitySlot,
  closeDb,
  createStaffInvitation,
  getDb,
  interviewSlots,
  jobs,
  jobStaffAssignments,
  listPersonCalendarConnections,
  organizations,
  personCalendarConnections,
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
import { eq } from "drizzle-orm";
import { RouterContextProvider } from "react-router";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { acceptInvitation, signInStaff } from "../auth/staff-actions.server";
import { i18nextMiddleware } from "../i18n/i18next.server";
import { loader } from "./org-calendar-window";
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
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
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

async function staffSession(name = "Staff member"): Promise<{ cookie: string; personId: string }> {
  const email = `staff-${randomUUID()}@example.com`;
  const password = "staff password 123";
  const created = await createStaffInvitation(
    getDb(),
    { organizationId },
    { email, role: "member", invitedByPersonId: inviterId },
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

async function seedConfirmedInterview(interviewerPersonId: string, startsAt: Date) {
  const job = first(
    await t.db
      .insert(jobs)
      .values({
        organizationId,
        title: "SRE",
        posting: {
          schemaVersion: JOB_POSTING_VERSION,
          title: "SRE",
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
    personId: interviewerPersonId,
    role: "interviewer",
  });
  const candidate = first(
    await t.db
      .insert(persons)
      .values({
        name: "Taro Candidate",
        resume: { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name: "Taro Candidate" } },
      })
      .returning(),
  );
  const applied = await openCandidacyForTest(t.db, { personId: candidate.id, jobId: job.id });
  return first(
    await t.db
      .insert(interviewSlots)
      .values({
        organizationId,
        candidacyId: applied.candidacy.id,
        startsAt,
        endsAt: new Date(startsAt.getTime() + 3_600_000),
        status: "confirmed",
      })
      .returning(),
  );
}

type LoaderData = Awaited<ReturnType<typeof loader>>;

async function runLoader(cookie: string, search: string): Promise<LoaderData> {
  const request = new Request(`http://localhost/org/calendar/window${search}`, {
    headers: { cookie },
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

const thrownBy = async (run: () => Promise<unknown>): Promise<unknown> => {
  try {
    await run();
  } catch (error) {
    return error;
  }
  throw new Error("expected a throw");
};

const DAY_MS = 24 * 60 * 60 * 1000;
const search = (from: Date, to: Date) =>
  `?from=${encodeURIComponent(from.toISOString())}&to=${encodeURIComponent(to.toISOString())}`;

describe("/org/calendar/window", () => {
  it("AC9: the 3-day window carries the viewer's own slot and own confirmed interview, never a colleague's slot; an unconnected calendar answers no busy", async () => {
    const me = await staffSession("Me");
    const colleague = await staffSession("Colleague");
    const anchor = new Date(Date.now() + 10 * DAY_MS);
    anchor.setUTCMinutes(0, 0, 0);
    // My slot inside the window, my slot outside it, the colleague's slot inside it.
    const mine = await addAvailabilitySlot(getDb(), {
      personId: me.personId,
      startsAt: anchor,
      endsAt: new Date(anchor.getTime() + 2 * 3_600_000),
      source: "manual",
    });
    const outsideWindowMs = 5 * DAY_MS;
    await addAvailabilitySlot(getDb(), {
      personId: me.personId,
      startsAt: new Date(anchor.getTime() + outsideWindowMs),
      endsAt: new Date(anchor.getTime() + outsideWindowMs + 3_600_000),
      source: "manual",
    });
    await addAvailabilitySlot(getDb(), {
      personId: colleague.personId,
      startsAt: anchor,
      endsAt: new Date(anchor.getTime() + 3_600_000),
      source: "manual",
    });
    const interview = await seedConfirmedInterview(
      me.personId,
      new Date(anchor.getTime() + DAY_MS),
    );

    const data = await runLoader(
      me.cookie,
      search(new Date(anchor.getTime() - DAY_MS), new Date(anchor.getTime() + 2 * DAY_MS)),
    );
    expect(data.slots.map((slot) => slot.id)).toEqual([mine.id]);
    expect(data.interviews.map((entry) => entry.id)).toEqual([interview.id]);
    expect(data.busy).toEqual([]);
    expect(data).toMatchObject({ unread: false, expired: false });
    expect(typeof data.timeZone === "string" || data.timeZone === null).toBe(true);
    // No personId of anyone rides the wire.
    expect(JSON.stringify(data)).not.toContain(colleague.personId);
  });

  it("AC6: a reversed window is the typed 400 (the shared contract's `invalid`)", async () => {
    const me = await staffSession();
    const now = Date.now();
    const reversed = await thrownBy(() =>
      runLoader(me.cookie, search(new Date(now + DAY_MS), new Date(now))),
    );
    expect(reversed).toMatchObject({ init: { status: 400 }, data: { error: "invalid_window" } });
  });

  it("AC6: a window outside the horizon (100 days ahead, 10 days back) is the empty supply — my own slot inside it never rides back", async () => {
    const me = await staffSession();
    const now = Date.now();
    const ahead = new Date(now + 100 * DAY_MS);
    const behind = new Date(now - 10 * DAY_MS);
    for (const startsAt of [ahead, behind]) {
      await addAvailabilitySlot(getDb(), {
        personId: me.personId,
        startsAt,
        endsAt: new Date(startsAt.getTime() + 3_600_000),
        source: "manual",
      });
    }
    const empty = {
      timeZone: null,
      slots: [],
      interviews: [],
      busy: [],
      unread: false,
      expired: false,
    };
    expect(
      await runLoader(
        me.cookie,
        search(new Date(ahead.getTime() - DAY_MS), new Date(ahead.getTime() + DAY_MS)),
      ),
    ).toEqual(empty);
    expect(
      await runLoader(
        me.cookie,
        search(new Date(behind.getTime() - DAY_MS), new Date(behind.getTime() + DAY_MS)),
      ),
    ).toEqual(empty);
  });

  it("AC9: a connected calendar pulls the viewer's OWN Google busy into the window — the colleague's connection is never dialed", async () => {
    vi.stubEnv("MW_CONNECTOR_GOOGLE_CALENDAR_CLIENT_ID", "test-calendar-client");
    vi.stubEnv("MW_CONNECTOR_GOOGLE_CALENDAR_CLIENT_SECRET", "test-calendar-secret");
    const me = await staffSession("Me");
    const colleague = await staffSession("Colleague");
    const connect = (personId: string, sub: string, accessToken: string) =>
      upsertPersonCalendarConnection(getDb(), {
        personId,
        provider: "google_calendar",
        externalAccountId: sub,
        accountEmail: `${sub}@gmail.com`,
        accessToken,
        refreshToken: `1//${sub}`,
        // Fresh: the read never refreshes, so the only dial is freebusy.
        accessTokenExpiresAt: new Date(Date.now() + 3_600_000),
      });
    await connect(me.personId, "sub-me", "ya29.mine");
    await connect(colleague.personId, "sub-colleague", "ya29.theirs");
    const anchor = new Date(Date.now() + 10 * DAY_MS);
    anchor.setUTCMinutes(0, 0, 0);
    const busyStart = new Date(anchor.getTime() + 3_600_000);
    const busyEnd = new Date(anchor.getTime() + 2 * 3_600_000);
    // The Google seam, stubbed at the global fetch the route's connector
    // deps default to: records who was dialed, answers one busy interval.
    const dialed: string[] = [];
    vi.stubGlobal("fetch", async (url: string, init: { headers: Record<string, string> }) => {
      expect(url).toBe("https://www.googleapis.com/calendar/v3/freeBusy");
      dialed.push(init.headers.authorization ?? "");
      return {
        status: 200,
        headers: { get: () => null },
        text: async () =>
          JSON.stringify({
            calendars: {
              primary: {
                busy: [{ start: busyStart.toISOString(), end: busyEnd.toISOString() }],
              },
            },
          }),
        arrayBuffer: async () => new ArrayBuffer(0),
      };
    });

    const data = await runLoader(
      me.cookie,
      search(new Date(anchor.getTime() - DAY_MS), new Date(anchor.getTime() + 2 * DAY_MS)),
    );
    expect(data.busy).toEqual([{ start: busyStart.toISOString(), end: busyEnd.toISOString() }]);
    // One dial, mine — the colleague's bearer never left the server.
    expect(dialed).toEqual(["Bearer ya29.mine"]);
  });

  describe("AC6: what the union is not — a window a live calendar left unread, an expired connection", () => {
    const TOKEN_URL = "https://oauth2.googleapis.com/token";
    const answer = (status: number, body: unknown) => ({
      status,
      headers: { get: () => null },
      text: async () => JSON.stringify(body),
      arrayBuffer: async () => new ArrayBuffer(0),
    });

    /** Google answering free/busy with `status`; the token endpoint refuses every refresh as revoked. */
    function google(status: number): string[] {
      const dialed: string[] = [];
      vi.stubGlobal("fetch", async (url: string) => {
        dialed.push(url);
        if (url === TOKEN_URL) return answer(400, { error: "invalid_grant" });
        return answer(status, status === 200 ? { calendars: { primary: { busy: [] } } } : {});
      });
      return dialed;
    }

    async function connected(): Promise<{
      cookie: string;
      personId: string;
      connectionId: string;
    }> {
      vi.stubEnv("MW_CONNECTOR_GOOGLE_CALENDAR_CLIENT_ID", "test-calendar-client");
      vi.stubEnv("MW_CONNECTOR_GOOGLE_CALENDAR_CLIENT_SECRET", "test-calendar-secret");
      const me = await staffSession("Me");
      const connection = await upsertPersonCalendarConnection(getDb(), {
        personId: me.personId,
        provider: "google_calendar",
        externalAccountId: "sub-me",
        accountEmail: "sub-me@gmail.com",
        accessToken: "ya29.mine",
        refreshToken: "1//sub-me",
        accessTokenExpiresAt: new Date(Date.now() + 3_600_000),
      });
      return { ...me, connectionId: connection.id };
    }

    const inside = () => {
      const anchor = new Date(Date.now() + 10 * DAY_MS);
      return search(new Date(anchor.getTime() - DAY_MS), new Date(anchor.getTime() + 2 * DAY_MS));
    };

    /** Nothing that names the connection rides the wire. */
    function expectNothingOfTheConnection(data: LoaderData, connectionId: string): void {
      const body = JSON.stringify(data);
      for (const named of [connectionId, "sub-me", "ya29.mine", "1//sub-me"]) {
        expect(body).not.toContain(named);
      }
    }

    it("a live calendar Google answers 503 leaves the window unread, the connection kept", async () => {
      const me = await connected();
      const dialed = google(503);
      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      try {
        const data = await runLoader(me.cookie, inside());
        expect(data).toMatchObject({ busy: [], unread: true, expired: false });
        expect(dialed.length).toBeGreaterThan(0);
        expectNothingOfTheConnection(data, me.connectionId);
      } finally {
        warn.mockRestore();
      }
      const views = await listPersonCalendarConnections(getDb(), me.personId);
      expect(views.map((view) => view.invalid)).toEqual([false]);
    });

    it("a 401 whose refresh is refused marks the connection and says expired", async () => {
      const me = await connected();
      google(401);
      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      try {
        const data = await runLoader(me.cookie, inside());
        expect(data).toMatchObject({ busy: [], unread: false, expired: true });
        expectNothingOfTheConnection(data, me.connectionId);
      } finally {
        warn.mockRestore();
      }
      const views = await listPersonCalendarConnections(getDb(), me.personId);
      expect(views.map((view) => view.invalid)).toEqual([true]);
    });

    it("a person whose only connection has expired is answered expired with no dial; outside the horizon nothing is said", async () => {
      const me = await connected();
      await t.db
        .update(personCalendarConnections)
        .set({ invalidAt: new Date() })
        .where(eq(personCalendarConnections.id, me.connectionId));
      const dialed = google(200);
      const data = await runLoader(me.cookie, inside());
      expect(data).toMatchObject({ busy: [], unread: false, expired: true });
      expect(dialed).toEqual([]);
      expectNothingOfTheConnection(data, me.connectionId);

      const ahead = new Date(Date.now() + 100 * DAY_MS);
      expect(
        await runLoader(
          me.cookie,
          search(new Date(ahead.getTime() - DAY_MS), new Date(ahead.getTime() + DAY_MS)),
        ),
      ).toMatchObject({ unread: false, expired: false });
      expect(dialed).toEqual([]);
    });
  });
});

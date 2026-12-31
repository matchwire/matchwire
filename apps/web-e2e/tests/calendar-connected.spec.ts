import { randomUUID } from "node:crypto";
import { type Browser, type BrowserContext, expect, type Page, test } from "@playwright/test";
import enAvailability from "../../web/app/locales/en/availability.json" with { type: "json" };
import enCommon from "../../web/app/locales/en/common.json" with { type: "json" };
import jaAvailability from "../../web/app/locales/ja/availability.json" with { type: "json" };
import jaCommon from "../../web/app/locales/ja/common.json" with { type: "json" };
import { CANDIDATE_PROFILE_VERSION } from "@matchwire/schema";
import { E2E_GOOGLE_ANSWERS, refusedByCalendarProvider } from "../helpers/calendar-connector";
import { seedScenePublishedJob } from "../helpers/candidate-seed";
import { expectHeldInside } from "../helpers/card-read-failed";
import { E2E_CALENDAR_PORT, seedApplicationGrant, withDb } from "../helpers/db";
import { expectHydrated } from "../helpers/hydration";
import { collectPageMetrics, pageOverflowPx } from "../helpers/reflow-geometry";
import { personByEmail, signInBoth } from "../helpers/session";

/**
 * The availability calendars of a person with a calendar connected, when the
 * read of their external events is cut off (design ledger D-295), when the
 * server could not read Google, and when a connection has expired (D-445) —
 * and the decision panel's 3-day grid of the same person, which says the
 * last two in the same seat (D-447) and reads the days it is stepped to
 * (D-448).
 * Walked on the calendar lane — the one server with a connector client,
 * made-up — so the status seat and its read exist at all.
 *
 * Nothing here reaches the calendar provider. The lane's server answers
 * Google's two endpoints itself, by the seeded row's access token
 * (`E2E_GOOGLE_ANSWERS`), and refuses and records any other host it is asked
 * to dial. Every request the walk's contexts make is recorded too; none may
 * leave this server, and the server may refuse none.
 */

const ORIGIN = `http://localhost:${E2E_CALENDAR_PORT}`;
const FACES = {
  candidate: { path: "/calendar", read: "/api/availability-busy.data" },
  staff: { path: "/org/calendar", read: "/api/org-availability-busy.data" },
} as const;
type Face = (typeof FACES)[keyof typeof FACES];

/** What the browser side does with the one read. */
type Wire =
  /** Let through: the server answers with what Google answered it. */
  | "pass"
  /** Cut off before any answer. */
  | "cut";

interface Grip {
  wire: Wire;
  /** Reads seen so far. */
  seen: number;
}

async function grip(page: Page, face: Face, wire: Wire): Promise<Grip> {
  const held: Grip = { wire, seen: 0 };
  await page.route(
    (url) => url.pathname === face.read,
    async (route) => {
      held.seen += 1;
      if (held.wire === "cut") {
        await route.abort("failed");
        return;
      }
      await route.continue();
    },
  );
  return held;
}

/** Every origin a context asked for that is not this lane's server. */
function recordOutside(context: BrowserContext, outside: string[]): void {
  context.on("request", (request) => {
    const url = new URL(request.url());
    if (url.protocol.startsWith("http") && url.origin !== ORIGIN) outside.push(url.origin);
  });
}

const seat = (page: Page, state: "connected" | "readFailed" | "expired") =>
  page.getByTestId(`availability-calendar-status-${state}`);
const sentence = (page: Page) => page.getByTestId("availability-calendar-read-failed");
const hand = (page: Page) => page.getByTestId("availability-calendar-read-failed-retry");
const bands = (page: Page) => page.locator('[data-testid^="availability-busy-"]');
const legend = (page: Page) => page.getByTestId("availability-legend-busy");

/** The page is still the calendar: no error screen took its place. */
async function expectPageKept(page: Page): Promise<void> {
  await expect(page.getByTestId("availability-calendar")).toBeVisible();
  await expect(page.getByText(enCommon.error.loadFailed)).toHaveCount(0);
}

/** The seat says the week could not be read, and nothing is laid over the grid. */
async function expectTold(page: Page): Promise<void> {
  await expectPageKept(page);
  await expect(sentence(page)).toHaveText(enAvailability.toolbar.calendarReadFailed);
  await expect(sentence(page)).toHaveAttribute("role", "status");
  await expect(hand(page)).toHaveText(enCommon.error.reload);
  await expect(hand(page)).toBeEnabled();
  await expect(seat(page, "readFailed")).toBeVisible();
  await expect(seat(page, "connected")).toHaveCount(0);
  await expect(legend(page)).toHaveCount(0);
  await expect(bands(page)).toHaveCount(0);
}

/** The seat says connected, with the events and their legend entry on the grid. */
async function expectEvents(page: Page): Promise<void> {
  await expectPageKept(page);
  await expect(seat(page, "connected")).toContainText(enAvailability.toolbar.calendarConnected);
  await expect(sentence(page)).toHaveText("");
  await expect(hand(page)).toHaveCount(0);
  await expect(legend(page)).toBeVisible();
  await expect(bands(page).first()).toBeAttached();
}

/**
 * One connection row for the person; Google answers it by its access token.
 * The row holds a refresh token, so a 401 dials the token endpoint, which the
 * stand-in refuses as revoked.
 */
async function seedConnection(
  personId: string,
  accessToken: string,
  state: "live" | "expired" = "live",
): Promise<string> {
  return await withDb(async (client) => {
    const inserted = await client.query<{ id: string }>(
      `INSERT INTO person_calendar_connections
         (person_id, provider, external_account_id, account_email, access_token, refresh_token,
          access_token_expires_at, invalid_at)
       VALUES ($1, 'google_calendar', $2, 'made-up@example.invalid', $3, 'e2e-google-refresh',
               now() + interval '1 hour', CASE WHEN $4 THEN now() END)
       RETURNING id`,
      [personId, `e2e-${accessToken}`, accessToken, state === "expired"],
    );
    const id = inserted.rows[0]?.id;
    if (id === undefined) throw new Error("the connection row was not written");
    return id;
  });
}

/** What Google answers for every connection the person holds from now on. */
async function googleAnswers(personId: string, accessToken: string): Promise<void> {
  await withDb((client) =>
    client.query("UPDATE person_calendar_connections SET access_token = $2 WHERE person_id = $1", [
      personId,
      accessToken,
    ]),
  );
}

async function freshPage(
  browser: Browser,
  storageState: string,
  outside: string[],
  locale = "en-US",
): Promise<Page> {
  const context = await browser.newContext({ storageState, locale, baseURL: ORIGIN });
  recordOutside(context, outside);
  return await context.newPage();
}

test("a connected person's calendars keep the page when the external events' read is cut off, say so in the status seat and read again", async ({
  browser,
  page,
}, testInfo) => {
  test.setTimeout(180_000);
  const outside: string[] = [];
  recordOutside(page.context(), outside);

  const email = await signInBoth(page);
  const person = await personByEmail(email);
  // The lane's server has the connector: the connections tab offers the calendar (AC12).
  await page.goto("/calendar?settings=connections");
  await expect(page.getByTestId("connections-calendar-unavailable")).toHaveCount(0);
  // A live connection Google answers with events (the lane's server answers for it).
  await seedConnection(person.id, E2E_GOOGLE_ANSWERS.events);
  const storageState = testInfo.outputPath("state.json");
  await page.context().storageState({ path: storageState });

  try {
    // AC1, both faces: opened while the one read is cut.
    for (const face of [FACES.candidate, FACES.staff]) {
      const walk = await freshPage(browser, storageState, outside);
      const read = await grip(walk, face, "cut");
      await walk.goto(face.path);
      await expectHydrated(walk);
      await expectTold(walk);
      expect(read.seen).toBeGreaterThanOrEqual(1);

      // Pressed while the line is still down: said again, and the hand keeps the focus.
      await hand(walk).focus();
      const seenBefore = read.seen;
      await walk.keyboard.press("Enter");
      await expect.poll(() => read.seen).toBeGreaterThan(seenBefore);
      await expectTold(walk);
      await expect(hand(walk)).toBeFocused();

      // The line is back: the hand reads the week, and the status takes the focus.
      read.wire = "pass";
      await walk.keyboard.press("Enter");
      await expectEvents(walk);
      await expect(walk.getByTestId("availability-calendar-status-text")).toBeFocused();
      await walk.context().close();
    }

    // AC2 + AC3 on the candidate's calendar, events on the grid.
    {
      const face = FACES.candidate;
      const walk = await freshPage(browser, storageState, outside);
      const read = await grip(walk, face, "pass");
      await walk.goto(face.path);
      await expectHydrated(walk);
      await expectEvents(walk);

      // AC3: an open time added while the re-read behind it is cut. The card
      // is filled first: a day outside the visible week walks the grid to
      // its week, and that week's events are read before the line drops.
      const slots = walk.locator('[data-testid^="availability-block-slot-"]');
      const day = new Date(Date.now() + 86_400_000);
      const date = `${day.getFullYear()}-${String(day.getMonth() + 1).padStart(2, "0")}-${String(day.getDate()).padStart(2, "0")}`;
      await walk.getByTestId("availability-add-button").click();
      await walk.getByTestId("availability-card-date").fill(date);
      await walk.getByTestId("availability-card-end").fill("23:45");
      await walk.getByTestId("availability-card-start").fill("20:00");
      await walk.getByTestId("availability-card-end").fill("21:00");
      await expectEvents(walk);
      const drawn = await bands(walk).count();
      const slotsBefore = await slots.count();
      read.wire = "cut";
      const seenBeforeSave = read.seen;
      await walk.getByTestId("availability-card-confirm").click();
      await expect(
        walk.getByTestId("toast").filter({ hasText: enAvailability.toast.added }),
      ).toBeVisible();
      await expect.poll(() => read.seen).toBeGreaterThan(seenBeforeSave);
      await expect(slots).toHaveCount(slotsBefore + 1);
      // The events that were drawn stay, and nothing is said.
      await expectEvents(walk);
      await expect(bands(walk)).toHaveCount(drawn);
      await expect(seat(walk, "readFailed")).toHaveCount(0);

      // AC2: walking to the next week with the read cut.
      await walk.getByTestId("availability-next").click();
      await expectTold(walk);
      read.wire = "pass";
      await hand(walk).click();
      await expectEvents(walk);
      await walk.context().close();
    }

    // AC4: the line itself goes down. No route is held here: an interception
    // would answer for the network and hide what the browser does offline.
    {
      const walk = await freshPage(browser, storageState, outside);
      await walk.goto(FACES.candidate.path);
      await expectHydrated(walk);
      await expectEvents(walk);
      await walk.context().setOffline(true);
      await walk.getByTestId("availability-next").click();
      await expectTold(walk);
      await walk.context().setOffline(false);
      await hand(walk).click();
      await expect(seat(walk, "connected")).toBeVisible();
      await expect(sentence(walk)).toHaveText("");
      await expectPageKept(walk);
      await walk.context().close();
    }

    // AC5: at the 320 floor the sentence, the hand and the link stay inside the toolbar, ja and en.
    for (const copy of [
      {
        locale: "ja-JP",
        said: jaAvailability.toolbar.calendarReadFailed,
        reload: jaCommon.error.reload,
      },
      {
        locale: "en-US",
        said: enAvailability.toolbar.calendarReadFailed,
        reload: enCommon.error.reload,
      },
    ]) {
      const walk = await freshPage(browser, storageState, outside, copy.locale);
      await walk.setViewportSize({ width: 320, height: 720 });
      await grip(walk, FACES.candidate, "cut");
      await walk.goto(FACES.candidate.path);
      await expectHydrated(walk);
      await expect(sentence(walk)).toHaveText(copy.said);
      await expect(hand(walk)).toHaveText(copy.reload);
      const toolbar = seat(walk, "readFailed").locator("xpath=..");
      await expectHeldInside(seat(walk, "readFailed"), toolbar);
      await expectHeldInside(sentence(walk), toolbar);
      await expectHeldInside(hand(walk), toolbar);
      await expectHeldInside(walk.getByTestId("availability-calendar-settings-link"), toolbar);
      expect(pageOverflowPx(await walk.evaluate(collectPageMetrics))).toBeLessThanOrEqual(1);
      await walk.context().close();
    }
  } finally {
    await withDb(async (client) => {
      await client.query("DELETE FROM person_calendar_connections WHERE person_id = $1", [
        person.id,
      ]);
      await client.query("DELETE FROM availability_slots WHERE person_id = $1", [person.id]);
    });
  }

  // Nothing the walk did left this server (AC12).
  expect(outside).toEqual([]);
  expect(refusedByCalendarProvider()).toEqual([]);
});

const expiredSentence = (page: Page) => page.getByTestId("availability-calendar-expired");

/** The seat says a connection has expired: no hand, Settings where it is mended. */
async function expectExpired(page: Page, said: string, overlaid: boolean): Promise<void> {
  await expectPageKept(page);
  await expect(seat(page, "expired")).toBeVisible();
  await expect(expiredSentence(page)).toHaveText(said);
  await expect(expiredSentence(page)).toHaveAttribute("role", "status");
  await expect(seat(page, "connected")).toHaveCount(0);
  await expect(hand(page)).toHaveCount(0);
  await expect(page.getByTestId("availability-calendar-settings-link")).toBeVisible();
  if (overlaid) {
    await expect(legend(page)).toBeVisible();
    await expect(bands(page).first()).toBeAttached();
  } else {
    await expect(legend(page)).toHaveCount(0);
    await expect(bands(page)).toHaveCount(0);
  }
}

test("a calendar the server could not read from Google, or whose connection expired, says so in the status seat", async ({
  browser,
  page,
}, testInfo) => {
  test.setTimeout(180_000);
  const outside: string[] = [];
  recordOutside(page.context(), outside);

  const email = await signInBoth(page);
  const person = await personByEmail(email);
  const storageState = testInfo.outputPath("state.json");
  await page.context().storageState({ path: storageState });

  try {
    // AC2, both faces: Google does not answer the week. The page stays and the
    // seat offers the hand; once Google answers, the hand brings the events.
    await seedConnection(person.id, E2E_GOOGLE_ANSWERS.unavailable);
    for (const face of [FACES.candidate, FACES.staff]) {
      await googleAnswers(person.id, E2E_GOOGLE_ANSWERS.unavailable);
      const walk = await freshPage(browser, storageState, outside);
      await walk.goto(face.path);
      await expectHydrated(walk);
      await expectTold(walk);

      await googleAnswers(person.id, E2E_GOOGLE_ANSWERS.events);
      await hand(walk).focus();
      await walk.keyboard.press("Enter");
      await expectEvents(walk);
      await expect(walk.getByTestId("availability-calendar-status-text")).toBeFocused();
      await walk.context().close();
    }

    // The read finds the grant dead (a 401, the refresh refused): the seat
    // changes from connected to the expired sentence without the page reopening.
    {
      await googleAnswers(person.id, E2E_GOOGLE_ANSWERS.refused);
      const walk = await freshPage(browser, storageState, outside);
      await walk.goto(FACES.candidate.path);
      await expectHydrated(walk);
      await expectExpired(walk, enAvailability.toolbar.calendarExpired, false);
      await walk.context().close();
    }

    // AC1, both faces: the only connection has expired. Nothing is read, and
    // Settings opens the connections tab, where that row offers Reconnect.
    const connections = await withDb(async (client) => {
      const rows = await client.query<{ id: string; invalid: boolean }>(
        "SELECT id, invalid_at IS NOT NULL AS invalid FROM person_calendar_connections WHERE person_id = $1",
        [person.id],
      );
      return rows.rows;
    });
    expect(connections).toHaveLength(1);
    expect(connections[0]?.invalid).toBe(true);
    for (const face of [FACES.candidate, FACES.staff]) {
      const walk = await freshPage(browser, storageState, outside);
      const read = await grip(walk, face, "pass");
      await walk.goto(face.path);
      await expectHydrated(walk);
      await expectExpired(walk, enAvailability.toolbar.calendarExpired, false);
      expect(read.seen).toBe(0);
      await walk.getByTestId("availability-calendar-settings-link").click();
      await expect(walk.getByTestId(`calendar-reconnect-${connections[0]?.id}`)).toBeVisible();
      await walk.context().close();
    }

    // Beside a live connection the expired sentence stays, with the live calendar's events.
    await seedConnection(person.id, E2E_GOOGLE_ANSWERS.events);
    {
      const walk = await freshPage(browser, storageState, outside);
      await walk.goto(FACES.staff.path);
      await expectHydrated(walk);
      await expectExpired(walk, enAvailability.toolbar.calendarExpired, true);
      await walk.context().close();
    }

    // AC3: at the 320 floor the sentence and Settings stay inside the toolbar, ja and en.
    for (const copy of [
      { locale: "ja-JP", said: jaAvailability.toolbar.calendarExpired },
      { locale: "en-US", said: enAvailability.toolbar.calendarExpired },
    ]) {
      const walk = await freshPage(browser, storageState, outside, copy.locale);
      await walk.setViewportSize({ width: 320, height: 720 });
      await walk.goto(FACES.candidate.path);
      await expectHydrated(walk);
      await expect(expiredSentence(walk)).toHaveText(copy.said);
      const toolbar = seat(walk, "expired").locator("xpath=..");
      await expectHeldInside(seat(walk, "expired"), toolbar);
      await expectHeldInside(expiredSentence(walk), toolbar);
      await expectHeldInside(walk.getByTestId("availability-calendar-settings-link"), toolbar);
      expect(pageOverflowPx(await walk.evaluate(collectPageMetrics))).toBeLessThanOrEqual(1);
      await walk.context().close();
    }
  } finally {
    await withDb((client) =>
      client.query("DELETE FROM person_calendar_connections WHERE person_id = $1", [person.id]),
    );
  }

  // AC4: nothing the walk did left this server, and the server dialed nobody it does not stand in for.
  expect(outside).toEqual([]);
  expect(refusedByCalendarProvider()).toEqual([]);
});

/**
 * The walker as a hiring member with one schedule decision to take: a job
 * they own whose interviewing candidacy accepted two slots (2 and 3 days out,
 * 02:00 UTC — the agreed day is the panel's middle column), their own open
 * time on the agreed day, and a confirmed interview they sit on (another
 * job, as its interviewer). The decisions page's card opens the panel.
 */
async function seedScheduleDecision(
  personId: string,
  organizationId: string,
): Promise<{ candidacyId: string; slotIds: string[] }> {
  const tag = personId.slice(0, 8);
  return await withDb(async (client) => {
    const job = async (title: string) => {
      const id = await seedScenePublishedJob({
        organizationId,
        title,
        description: "E2E decision panel posting.",
      });
      const requisition = await client.query<{ id: string }>(
        "INSERT INTO requisitions (organization_id, job_id) VALUES ($1, $2) RETURNING id",
        [organizationId, id],
      );
      return { id, requisitionId: requisition.rows[0]?.id as string };
    };
    const candidacy = async (requisitionId: string, name: string) => {
      const candidate = await client.query<{ id: string }>(
        "INSERT INTO persons (name, email, resume) VALUES ($1, $2, $3) RETURNING id",
        [
          name,
          `panel-${randomUUID()}@example.com`,
          JSON.stringify({ schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name } }),
        ],
      );
      const candidateId = candidate.rows[0]?.id as string;
      const inserted = await client.query<{ id: string }>(
        `INSERT INTO candidacies
           (organization_id, requisition_id, person_id, state, applied_at, state_changed_at)
         VALUES ($1, $2, $3, 'interviewing', now(), now()) RETURNING id`,
        [organizationId, requisitionId, candidateId],
      );
      await seedApplicationGrant(client, organizationId, candidateId);
      return inserted.rows[0]?.id as string;
    };

    const owned = await job(`Panel Schedule ${tag}`);
    await client.query(
      `INSERT INTO job_staff_assignments (organization_id, job_id, person_id, role)
       VALUES ($1, $2, $3, 'owner')`,
      [organizationId, owned.id, personId],
    );
    const candidacyId = await candidacy(owned.requisitionId, "Scheduling Candidate");
    const slotIds: string[] = [];
    for (const day of [2, 3]) {
      const slot = await client.query<{ id: string }>(
        `INSERT INTO interview_slots
           (organization_id, candidacy_id, starts_at, ends_at, status, candidate_response, responded_at)
         VALUES ($1, $2,
                 date_trunc('day', now()) + make_interval(days => $3, hours => 2),
                 date_trunc('day', now()) + make_interval(days => $3, hours => 3),
                 'proposed', 'accepted', now()) RETURNING id`,
        [organizationId, candidacyId, day],
      );
      slotIds.push(slot.rows[0]?.id as string);
    }
    await client.query(
      `INSERT INTO availability_slots (person_id, starts_at, ends_at, source)
       VALUES ($1,
               date_trunc('day', now()) + make_interval(days => 2, hours => 5),
               date_trunc('day', now()) + make_interval(days => 2, hours => 6),
               'manual')`,
      [personId],
    );

    const sat = await job(`Panel Interview ${tag}`);
    await client.query(
      `INSERT INTO job_staff_assignments (organization_id, job_id, person_id, role)
       VALUES ($1, $2, $3, 'interviewer')`,
      [organizationId, sat.id, personId],
    );
    const interviewed = await candidacy(sat.requisitionId, "Confirmed Candidate");
    await client.query(
      `INSERT INTO interview_slots (organization_id, candidacy_id, starts_at, ends_at, status)
       VALUES ($1, $2,
               date_trunc('day', now()) + make_interval(days => 2, hours => 7),
               date_trunc('day', now()) + make_interval(days => 2, hours => 8),
               'confirmed')`,
      [organizationId, interviewed],
    );
    return { candidacyId, slotIds };
  });
}

/** Replaces the walker's connections: one row per answer, live unless named expired. */
async function connectionsOf(
  personId: string,
  rows: Array<{ answer: string; state?: "live" | "expired" }>,
): Promise<string[]> {
  await withDb((client) =>
    client.query("DELETE FROM person_calendar_connections WHERE person_id = $1", [personId]),
  );
  const ids: string[] = [];
  for (const row of rows) ids.push(await seedConnection(personId, row.answer, row.state));
  return ids;
}

test("the decision panel's 3-day grid says a window Google left unread, and an expired connection, in its toolbar seat", async ({
  browser,
  page,
}, testInfo) => {
  test.setTimeout(240_000);
  const outside: string[] = [];
  recordOutside(page.context(), outside);

  const email = await signInBoth(page);
  const person = await personByEmail(email);
  const { candidacyId, slotIds } = await seedScheduleDecision(person.id, person.organizationId);
  const storageState = testInfo.outputPath("state.json");
  await page.context().storageState({ path: storageState });

  const panel = (walk: Page) => walk.getByTestId("decision-calendar-panel");
  const inPanel = (walk: Page, testId: string) => panel(walk).getByTestId(testId);
  const panelBands = (walk: Page) => panel(walk).locator('[data-testid^="availability-busy-"]');

  /** Opens the card's panel from the decisions page; the panel's own read decides what it says. */
  async function openPanel(locale = "en-US", width?: number): Promise<Page> {
    const walk = await freshPage(browser, storageState, outside, locale);
    if (width !== undefined) await walk.setViewportSize({ width, height: 720 });
    await walk.goto("/org/decisions");
    await expectHydrated(walk);
    await walk
      .getByTestId(`decision-card-schedule-${candidacyId}`)
      .getByTestId("decision-open")
      .click();
    await expect(inPanel(walk, "availability-calendar")).toBeVisible();
    await expect(inPanel(walk, "slide-over-close")).toBeFocused();
    return walk;
  }

  /** What the panel draws whatever Google answered: the open time, the interview, the agreed slots. */
  async function expectSupply(walk: Page): Promise<void> {
    await expect(panel(walk).locator('[data-testid^="availability-block-slot-"]')).toHaveCount(1);
    await expect(panel(walk).locator('[data-testid^="availability-block-interview-"]')).toHaveCount(
      1,
    );
    await expect(panel(walk).locator('[data-testid^="availability-highlight-"]')).toHaveCount(2);
    await expect(inPanel(walk, `decision-schedule-confirm-${slotIds[0]}`)).toBeVisible();
    await expect(inPanel(walk, "decision-calendar-read-failed")).toHaveCount(0);
    // The legend stays the panel's three: the bands name themselves.
    await expect(inPanel(walk, "availability-legend-busy")).toHaveCount(0);
    await expect(walk.getByText(enCommon.error.loadFailed)).toHaveCount(0);
  }

  /** The third state: the sentence, its hand and Settings, and no events drawn. */
  async function expectUnread(walk: Page, said: string, reload: string): Promise<void> {
    await expect(inPanel(walk, "availability-calendar-status-readFailed")).toBeVisible();
    await expect(inPanel(walk, "availability-calendar-read-failed")).toHaveText(said);
    await expect(inPanel(walk, "availability-calendar-read-failed")).toHaveAttribute(
      "role",
      "status",
    );
    await expect(inPanel(walk, "availability-calendar-read-failed-retry")).toHaveText(reload);
    await expect(inPanel(walk, "availability-calendar-settings-link")).toBeVisible();
    await expect(panelBands(walk)).toHaveCount(0);
  }

  /** The fourth state: the expired sentence and Settings, no hand; the live calendars' events as given. */
  async function expectExpiredSeat(walk: Page, events: boolean): Promise<void> {
    await expect(inPanel(walk, "availability-calendar-status-expired")).toBeVisible();
    await expect(inPanel(walk, "availability-calendar-expired")).toHaveText(
      enAvailability.toolbar.calendarExpired,
    );
    await expect(inPanel(walk, "availability-calendar-read-failed-retry")).toHaveCount(0);
    await expect(inPanel(walk, "availability-calendar-settings-link")).toBeVisible();
    if (events) await expect(panelBands(walk)).toHaveCount(3);
    else await expect(panelBands(walk)).toHaveCount(0);
  }

  try {
    // The control: every live calendar answered — three days of events, no seat.
    await connectionsOf(person.id, [{ answer: E2E_GOOGLE_ANSWERS.events }]);
    {
      const walk = await openPanel();
      await expectSupply(walk);
      await expect(panelBands(walk)).toHaveCount(3);
      await expect(
        panel(walk).locator('[data-testid^="availability-calendar-status-"]'),
      ).toHaveCount(0);
      await walk.context().close();
    }

    // AC1: Google answers 503. Once it answers, the hand brings the events and Close the focus.
    await connectionsOf(person.id, [{ answer: E2E_GOOGLE_ANSWERS.unavailable }]);
    {
      const walk = await openPanel();
      await expectSupply(walk);
      await expectUnread(walk, enAvailability.toolbar.calendarReadFailed, enCommon.error.reload);
      await googleAnswers(person.id, E2E_GOOGLE_ANSWERS.events);
      await inPanel(walk, "availability-calendar-read-failed-retry").focus();
      await walk.keyboard.press("Enter");
      await expect(panelBands(walk)).toHaveCount(3);
      await expect(
        panel(walk).locator('[data-testid^="availability-calendar-status-"]'),
      ).toHaveCount(0);
      await expect(inPanel(walk, "slide-over-close")).toBeFocused();
      await expectSupply(walk);
      await walk.context().close();
    }

    // AC3: one live calendar answers and another does not — none of the events are drawn.
    await connectionsOf(person.id, [
      { answer: E2E_GOOGLE_ANSWERS.events },
      { answer: E2E_GOOGLE_ANSWERS.unavailable },
    ]);
    {
      const walk = await openPanel();
      await expectSupply(walk);
      await expectUnread(walk, enAvailability.toolbar.calendarReadFailed, enCommon.error.reload);
      await walk.context().close();
    }

    // AC3: a live calendar that answers beside an expired one — its events, and the expired sentence.
    await connectionsOf(person.id, [
      { answer: E2E_GOOGLE_ANSWERS.events },
      { answer: E2E_GOOGLE_ANSWERS.refused, state: "expired" },
    ]);
    {
      const walk = await openPanel();
      await expectSupply(walk);
      await expectExpiredSeat(walk, true);
      await walk.context().close();
    }

    // AC2: the only connection has expired. Settings opens the connections tab over
    // the decisions page, where that row offers Reconnect; closed, the panel is still there.
    const [expiredId] = await connectionsOf(person.id, [
      { answer: E2E_GOOGLE_ANSWERS.refused, state: "expired" },
    ]);
    {
      const walk = await openPanel();
      await expectSupply(walk);
      await expectExpiredSeat(walk, false);
      await inPanel(walk, "availability-calendar-settings-link").click();
      await expect(walk.getByTestId("settings-modal")).toBeVisible();
      await expect(walk).toHaveURL(/\/org\/decisions\?settings=connections$/);
      await expect(walk.getByTestId(`calendar-reconnect-${expiredId}`)).toBeVisible();
      await walk.keyboard.press("Escape");
      await expect(walk.getByTestId("settings-modal")).toHaveCount(0);
      await expect(panel(walk)).toBeVisible();
      await expectExpiredSeat(walk, false);
      await walk.context().close();
    }

    // AC4: at the 320 floor the sentence, the hand and Settings stay inside the panel, ja and en.
    await connectionsOf(person.id, [{ answer: E2E_GOOGLE_ANSWERS.unavailable }]);
    for (const copy of [
      {
        locale: "ja-JP",
        said: jaAvailability.toolbar.calendarReadFailed,
        reload: jaCommon.error.reload,
      },
      {
        locale: "en-US",
        said: enAvailability.toolbar.calendarReadFailed,
        reload: enCommon.error.reload,
      },
    ]) {
      const walk = await openPanel(copy.locale, 320);
      await expectUnread(walk, copy.said, copy.reload);
      const box = panel(walk);
      for (const part of [
        "availability-calendar-status-readFailed",
        "availability-calendar-read-failed",
        "availability-calendar-read-failed-retry",
        "availability-calendar-settings-link",
      ]) {
        await expectHeldInside(inPanel(walk, part), box);
      }
      expect(pageOverflowPx(await walk.evaluate(collectPageMetrics))).toBeLessThanOrEqual(1);
      await walk.context().close();
    }
  } finally {
    await withDb(async (client) => {
      await client.query("DELETE FROM person_calendar_connections WHERE person_id = $1", [
        person.id,
      ]);
      await client.query("DELETE FROM availability_slots WHERE person_id = $1", [person.id]);
    });
  }

  // AC5: nothing the walk did left this server, and the server dialed nobody it does not stand in for.
  expect(outside).toEqual([]);
  expect(refusedByCalendarProvider()).toEqual([]);
});

/**
 * The walker with one schedule decision whose two agreed slots sit 5 days
 * apart (9 and 14 days out, 02:00 UTC — far enough that ‹ Previous never meets
 * this week's Monday), and, on each of the 12 days around them, their own
 * open hour (05:00 UTC) and a confirmed interview they sit on (07:00 UTC):
 * every 3 days the panel steps to hold 3 of each.
 */
const STEP_AGREED_DAY = 9;
async function seedSteppedDecision(
  personId: string,
  organizationId: string,
): Promise<{ candidacyId: string; slotIds: string[] }> {
  const tag = personId.slice(0, 8);
  return await withDb(async (client) => {
    const job = async (title: string, role: "owner" | "interviewer") => {
      const id = await seedScenePublishedJob({
        organizationId,
        title,
        description: "E2E decision panel posting.",
      });
      const requisition = await client.query<{ id: string }>(
        "INSERT INTO requisitions (organization_id, job_id) VALUES ($1, $2) RETURNING id",
        [organizationId, id],
      );
      await client.query(
        `INSERT INTO job_staff_assignments (organization_id, job_id, person_id, role)
         VALUES ($1, $2, $3, $4)`,
        [organizationId, id, personId, role],
      );
      return requisition.rows[0]?.id as string;
    };
    const candidacy = async (requisitionId: string, name: string) => {
      const candidate = await client.query<{ id: string }>(
        "INSERT INTO persons (name, email, resume) VALUES ($1, $2, $3) RETURNING id",
        [
          name,
          `panel-step-${randomUUID()}@example.com`,
          JSON.stringify({ schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name } }),
        ],
      );
      const candidateId = candidate.rows[0]?.id as string;
      const inserted = await client.query<{ id: string }>(
        `INSERT INTO candidacies
           (organization_id, requisition_id, person_id, state, applied_at, state_changed_at)
         VALUES ($1, $2, $3, 'interviewing', now(), now()) RETURNING id`,
        [organizationId, requisitionId, candidateId],
      );
      await seedApplicationGrant(client, organizationId, candidateId);
      return inserted.rows[0]?.id as string;
    };
    // Whole numbers only, written into the statement.
    const timed = (day: number, hour: number) =>
      `date_trunc('day', now()) + make_interval(days => ${day}, hours => ${hour})`;

    const owned = await job(`Panel Step ${tag}`, "owner");
    const candidacyId = await candidacy(owned, "Window Candidate");
    const slotIds: string[] = [];
    for (const day of [STEP_AGREED_DAY, STEP_AGREED_DAY + 5]) {
      const slot = await client.query<{ id: string }>(
        `INSERT INTO interview_slots
           (organization_id, candidacy_id, starts_at, ends_at, status, candidate_response, responded_at)
         VALUES ($1, $2, ${timed(day, 2)}, ${timed(day, 3)},
                 'proposed', 'accepted', now()) RETURNING id`,
        [organizationId, candidacyId],
      );
      slotIds.push(slot.rows[0]?.id as string);
    }

    const sat = await job(`Panel Step Interview ${tag}`, "interviewer");
    for (let day = STEP_AGREED_DAY - 4; day <= STEP_AGREED_DAY + 7; day += 1) {
      await client.query(
        `INSERT INTO availability_slots (person_id, starts_at, ends_at, source)
         VALUES ($1, ${timed(day, 5)}, ${timed(day, 6)}, 'manual')`,
        [personId],
      );
      // One confirmed interview per candidacy, so one candidacy per day.
      const interviewed = await candidacy(sat, `Confirmed Candidate ${day}`);
      await client.query(
        `INSERT INTO interview_slots (organization_id, candidacy_id, starts_at, ends_at, status)
         VALUES ($1, $2, ${timed(day, 7)}, ${timed(day, 8)}, 'confirmed')`,
        [organizationId, interviewed],
      );
    }
    return { candidacyId, slotIds };
  });
}

test("the decision panel reads the 3 days it is stepped to outside its opening read, and says in its seat what it could not read there", async ({
  browser,
  page,
}, testInfo) => {
  test.setTimeout(240_000);
  const outside: string[] = [];
  recordOutside(page.context(), outside);

  const email = await signInBoth(page);
  const person = await personByEmail(email);
  const { candidacyId } = await seedSteppedDecision(person.id, person.organizationId);
  const storageState = testInfo.outputPath("state.json");
  await page.context().storageState({ path: storageState });

  const panel = (walk: Page) => walk.getByTestId("decision-calendar-panel");
  const inPanel = (walk: Page, testId: string) => panel(walk).getByTestId(testId);
  const drawn = (walk: Page, prefix: string) =>
    panel(walk).locator(`[data-testid^="availability-${prefix}"]`);

  /** Opens the card's panel; `reads` counts the panel's reads of the window wire from then on. */
  async function openPanel(width?: number): Promise<{ walk: Page; reads: () => number }> {
    const walk = await freshPage(browser, storageState, outside);
    if (width !== undefined) await walk.setViewportSize({ width, height: 720 });
    let reads = 0;
    walk.on("request", (request) => {
      if (new URL(request.url()).pathname.startsWith("/org/calendar/window")) reads += 1;
    });
    await walk.goto("/org/decisions");
    await expectHydrated(walk);
    await walk
      .getByTestId(`decision-card-schedule-${candidacyId}`)
      .getByTestId("decision-open")
      .click();
    await expect(inPanel(walk, "availability-calendar")).toBeVisible();
    await expect(inPanel(walk, "slide-over-close")).toBeFocused();
    return { walk, reads: () => reads };
  }

  /** The 3 days drawn as the opening's are: 3 open hours, 3 interviews, 3 events, `frames` agreed slots. */
  async function expectThreeDays(walk: Page, frames: number, events = 3): Promise<void> {
    await expect(inPanel(walk, "decision-calendar-body")).toHaveAttribute("aria-busy", "false");
    await expect(drawn(walk, "block-slot-")).toHaveCount(3);
    await expect(drawn(walk, "block-interview-")).toHaveCount(3);
    await expect(drawn(walk, "busy-")).toHaveCount(events);
    await expect(drawn(walk, "highlight-")).toHaveCount(frames);
    await expect(inPanel(walk, "decision-calendar-read-failed")).toHaveCount(0);
    await expect(walk.getByText(enCommon.error.loadFailed)).toHaveCount(0);
  }
  const noSeat = (walk: Page) =>
    panel(walk).locator('[data-testid^="availability-calendar-status-"]');
  const step = async (walk: Page, way: "next" | "prev") => {
    await inPanel(walk, `availability-${way}`).click();
  };

  try {
    await connectionsOf(person.id, [{ answer: E2E_GOOGLE_ANSWERS.events }]);
    // AC1 (1280) and AC2 (320): Next reads the 3 days after the opening's, once, and draws them.
    for (const width of [undefined, 320]) {
      const { walk, reads } = await openPanel(width);
      await expectThreeDays(walk, 1);
      await expect.poll(reads).toBe(1);
      await step(walk, "next");
      await expectThreeDays(walk, 0);
      await expect(noSeat(walk)).toHaveCount(0);
      expect(reads()).toBe(2);
      await expect(inPanel(walk, "availability-next")).toBeFocused();
      if (width === undefined) {
        // Back to the opening's 3 days, then the 3 days before them.
        await step(walk, "prev");
        await expectThreeDays(walk, 1);
        await expect(noSeat(walk)).toHaveCount(0);
        await step(walk, "prev");
        await expectThreeDays(walk, 0);
        expect(reads()).toBe(4);
        // AC3: stepped on to the second agreed slot, 5 days after the first.
        await step(walk, "next");
        await step(walk, "next");
        await step(walk, "next");
        await expectThreeDays(walk, 1);
        await expect(noSeat(walk)).toHaveCount(0);
      }
      await walk.context().close();
    }

    // AC4: Google answers 503 for the stepped-to days — the open hours and the
    // interviews, the third state's sentence, its hand and Settings, no events.
    // Once Google answers, the hand reads those days and brings their events.
    {
      const { walk } = await openPanel();
      await expectThreeDays(walk, 1);
      await googleAnswers(person.id, E2E_GOOGLE_ANSWERS.unavailable);
      await step(walk, "next");
      await expect(inPanel(walk, "availability-calendar-status-readFailed")).toBeVisible();
      await expect(inPanel(walk, "availability-calendar-read-failed")).toHaveText(
        enAvailability.toolbar.calendarReadFailed,
      );
      await expect(inPanel(walk, "availability-calendar-read-failed-retry")).toHaveText(
        enCommon.error.reload,
      );
      await expect(inPanel(walk, "availability-calendar-settings-link")).toBeVisible();
      await expectThreeDays(walk, 0, 0);
      await googleAnswers(person.id, E2E_GOOGLE_ANSWERS.events);
      await inPanel(walk, "availability-calendar-read-failed-retry").click();
      await expectThreeDays(walk, 0);
      await expect(noSeat(walk)).toHaveCount(0);
      await walk.context().close();
    }
  } finally {
    await withDb(async (client) => {
      await client.query("DELETE FROM person_calendar_connections WHERE person_id = $1", [
        person.id,
      ]);
      await client.query("DELETE FROM availability_slots WHERE person_id = $1", [person.id]);
    });
  }

  // AC7: nothing the walk did left this server, and the server dialed nobody it does not stand in for.
  expect(outside).toEqual([]);
  expect(refusedByCalendarProvider()).toEqual([]);
});

import { randomUUID } from "node:crypto";
import { expect, type Locator, type Page, test } from "@playwright/test";
import enCommon from "../../web/app/locales/en/common.json" with { type: "json" };
import { scenePersonByEmail, seedScenePublishedJob } from "../helpers/candidate-seed";
import { seedApplicationGrant, withDb } from "../helpers/db";
import { gripRead, walkCutCardRead } from "../helpers/card-read-failed";
import { expectHydrated } from "../helpers/hydration";
import { holdListReads } from "../helpers/list-reads";
import { watchPanelFace } from "../helpers/panel-face";
import { expectManualTabActivation } from "../helpers/manual-tabs";
import {
  delayResidentReads,
  holdResidentReads,
  prepareColdPanelOpen,
} from "../helpers/panel-reads";
import {
  delayTabReads,
  expectNoPendingUnderBudget,
  installTabMoveObservers,
  readTabMoveCounts,
  resetTabMoveCounts,
  undelayTabReads,
} from "../helpers/tab-moves";
import { personByEmail, signInBoth, signInStaff } from "../helpers/session";
import { awaitUpperLayerOwnsEscape, closeLayerAndAwaitFocusReturn } from "../helpers/slide-over";
import { expectTypedValuesFold } from "../helpers/typed-value-fold";
import { CANDIDATE_PROFILE_VERSION } from "@matchwire/schema";

test.describe.configure({ mode: "serial" });

const suffix = randomUUID().slice(0, 8);

function staffDecisionsUrl(tail = ""): RegExp {
  const escaped = tail.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`^https?://[^/]+/org/decisions${escaped}$`);
}
const deciderEmail = `decide-staff-${suffix}@example.com`;

/** Serial-state carried across tests (fresh contexts per test). */
let organizationId = "";

async function seedJob(title: string): Promise<string> {
  return await seedScenePublishedJob({
    organizationId,
    title,
    description: "E2E decisions staff posting.",
  });
}

async function seedPerson(name: string, email: string): Promise<{ id: string; token: string }> {
  return await withDb(async (client) => {
    const result = await client.query<{ id: string; subject_token: string }>(
      `INSERT INTO persons (name, email, resume)
       VALUES ($1, $2, $3) RETURNING id, subject_token`,
      [name, email, JSON.stringify({ schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name } })],
    );
    const row = result.rows[0];
    if (row === undefined) throw new Error("person seed failed");
    return { id: row.id, token: row.subject_token };
  });
}

async function signInDecider(page: Page): Promise<{ personId: string }> {
  await signInStaff(page, deciderEmail, "Decide Staff");
  const person = await personByEmail(deciderEmail);
  organizationId = person.organizationId;
  return { personId: person.id };
}

// Install before navigation so the counters survive the deep link.
async function installPanelObservers(page: Page): Promise<void> {
  await page.addInitScript(() => {
    (window as { __scrimCount?: number }).__scrimCount = 0;
    (window as { __pendingCount?: number }).__pendingCount = 0;
    const counts = (node: HTMLElement, selector: string) =>
      node.matches(selector) || node.querySelector(selector) !== null;
    const observer = new MutationObserver((records) => {
      for (const record of records) {
        for (const node of record.addedNodes) {
          if (!(node instanceof HTMLElement)) continue;
          if (counts(node, '[data-testid="navigation-progress"]')) {
            (window as { __scrimCount?: number }).__scrimCount =
              ((window as { __scrimCount?: number }).__scrimCount ?? 0) + 1;
          }
          if (counts(node, '[data-testid="panel-pending"]')) {
            (window as { __pendingCount?: number }).__pendingCount =
              ((window as { __pendingCount?: number }).__pendingCount ?? 0) + 1;
          }
        }
      }
    });
    document.addEventListener("DOMContentLoaded", () =>
      observer.observe(document.body, { childList: true, subtree: true }),
    );
  });
}

/** The newest queue card's decision ref — the deep link's target. */
async function firstAdvanceRef(page: Page): Promise<string> {
  const testId = await page
    .locator('[data-testid^="decision-card-advance-"]')
    .first()
    .getAttribute("data-testid");
  return (testId ?? "").replace("decision-card-advance-", "");
}

function expectMiddleColumnDay(headTexts: string[]) {
  const middleDay = Number(headTexts[1]?.split(" ")[1]);
  const neighbours = [headTexts[0], headTexts[2]].map((text) => Number(text?.split(" ")[1]));
  expect(Number.isInteger(middleDay)).toBe(true);
  expect(neighbours.every((day) => Number.isInteger(day) && day !== middleDay)).toBe(true);
}

test("schedule confirm is undoable: the toast undo and the explicit log action", async ({
  page,
}) => {
  test.setTimeout(300_000);
  const { personId } = await signInDecider(page);

  // Route two accepted slots for an interviewing candidacy to its job owner.
  const jobId = await seedJob(`Decide Schedule ${suffix}`);
  const candidate = await seedPerson(
    "Schedule Candidate",
    `decide-candidate-${suffix}@example.com`,
  );
  // The screening detail's room door needs a candidacy of its own: an
  // `applied` one beside the `interviewing` one whose slots the schedule
  // decision reads.
  const advanceCandidate = await seedPerson(
    "Selection Candidate",
    `decide-advance-${suffix}@example.com`,
  );
  const { candidacyId, advanceCandidacyId, slot1, slot2 } = await withDb(async (client) => {
    const requisition = await client.query<{ id: string }>(
      `INSERT INTO requisitions (organization_id, job_id) VALUES ($1, $2)
         ON CONFLICT (organization_id, job_id) DO UPDATE SET updated_at = now() RETURNING id`,
      [organizationId, jobId],
    );
    const candidacy = await client.query<{ id: string }>(
      `INSERT INTO candidacies
         (organization_id, requisition_id, person_id, state, applied_at, state_changed_at)
       VALUES ($1, $2, $3, 'interviewing', now(), now()) RETURNING id`,
      [organizationId, requisition.rows[0]?.id, candidate.id],
    );
    await seedApplicationGrant(client, organizationId, candidate.id);
    const advanceCandidacy = await client.query<{ id: string }>(
      `INSERT INTO candidacies
         (organization_id, requisition_id, person_id, state, applied_at, state_changed_at)
       VALUES ($1, $2, $3, 'applied', now(), now()) RETURNING id`,
      [organizationId, requisition.rows[0]?.id, advanceCandidate.id],
    );
    await seedApplicationGrant(client, organizationId, advanceCandidate.id);
    const cid = candidacy.rows[0]?.id as string;
    const slots: string[] = [];
    for (const day of [2, 3]) {
      // Keep the interval within one day. The calendar splits highlights at midnight.
      const slot = await client.query<{ id: string }>(
        `INSERT INTO interview_slots
           (organization_id, candidacy_id, starts_at, ends_at, status, candidate_response, responded_at)
         VALUES ($1, $2,
                 date_trunc('day', now()) + make_interval(days => $3, hours => 2),
                 date_trunc('day', now()) + make_interval(days => $3, hours => 3),
                 'proposed', 'accepted', now()) RETURNING id`,
        [organizationId, cid, day],
      );
      slots.push(slot.rows[0]?.id as string);
    }
    await client.query(
      `INSERT INTO job_staff_assignments (organization_id, job_id, person_id, role)
       VALUES ($1, $2, $3, 'owner') ON CONFLICT DO NOTHING`,
      [organizationId, jobId, personId],
    );
    // The decider's own availability, two hours after the first agreed slot
    // ends, on the same anchored day: the panel's 3-day grid has a block to draw.
    await client.query(
      `INSERT INTO availability_slots (person_id, starts_at, ends_at, source)
       VALUES ($1,
               date_trunc('day', now()) + make_interval(days => 2, hours => 5),
               date_trunc('day', now()) + make_interval(days => 2, hours => 6),
               'manual')`,
      [personId],
    );
    return {
      candidacyId: cid,
      advanceCandidacyId: advanceCandidacy.rows[0]?.id as string,
      slot1: slots[0] as string,
      slot2: slots[1] as string,
    };
  });

  await page.goto(`/jobs/${jobId}/pipeline/${advanceCandidacyId}`);
  await page.getByTestId("candidate-room-door").click();
  await expect(page).toHaveURL(new RegExp(`/candidates/${advanceCandidate.id}\\?job=${jobId}$`));

  // Schedule confirmation alone exposes the toast undo.
  await page.goto("/org/decisions");
  const scheduleCard = page.getByTestId(`decision-card-schedule-${candidacyId}`);
  await expect(scheduleCard).toBeVisible();
  const deviceZone = await page.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone);
  await expect(scheduleCard.getByTestId("time-zone-note")).toHaveCount(1);
  await expect(scheduleCard.getByTestId("time-zone-note")).toContainText(deviceZone);

  const calendarPanel = page.getByTestId("decision-calendar-panel");
  await walkCutCardRead(page, {
    errors: enCommon.error,
    readPath: "/org/calendar/window.data",
    open: async () => {
      await scheduleCard.getByTestId("decision-open").focus();
      await page.keyboard.press("Enter");
    },
    banner: "decision-calendar-read-failed",
    kept: async () => {
      await expect(calendarPanel).toBeVisible();
      await expect(page.getByTestId("decision-calendar-title")).toHaveText("Calendar");
      await expect(page.getByTestId("decision-calendar-body")).toHaveAttribute(
        "aria-busy",
        "false",
      );
      await expect(calendarPanel.getByTestId("decision-calendar-agreed")).toBeVisible();
      await expect(calendarPanel.getByTestId(`decision-schedule-confirm-${slot1}`)).toBeVisible();
      await expect(calendarPanel.getByTestId("decision-schedule-repropose")).toBeVisible();
      await expect(calendarPanel.getByTestId("decision-calendar-note")).toBeVisible();
      await expect(calendarPanel.getByTestId("availability-calendar")).toHaveCount(0);
      await expect(scheduleCard).toHaveCount(1);
    },
    contentShown: async () => {
      await expect(calendarPanel.getByTestId("availability-calendar")).toBeVisible();
      await expect(calendarPanel.getByTestId("slide-over-close")).toBeFocused();
    },
  });
  // The next door is opened by key (`helpers/slide-over.ts`).
  await closeLayerAndAwaitFocusReturn(calendarPanel, () => page.keyboard.press("Escape"));

  await scheduleCard.getByTestId("decision-open").focus();
  await page.keyboard.press("Enter");
  const calendar = page.getByTestId("decision-calendar-panel");
  // Opened, Close takes the focus one tick after the paint — past the
  // Expand link, which is not an opening destination (D-245).
  await expect(calendar.getByTestId("slide-over-close")).toBeFocused();
  await expect(calendar).toBeVisible();
  await expect(page.getByTestId("decision-calendar-title")).toHaveText("Calendar");
  await expect(page.getByTestId("decision-calendar-body")).toHaveAttribute("aria-busy", "false");
  await expect(calendar.getByTestId("slide-over-expand")).toHaveAttribute("href", "/org/calendar");
  const headTexts = (
    await calendar.getByTestId("availability-day-heads").locator("span").allInnerTexts()
  ).filter((text) => text.trim() !== "");
  expect(headTexts).toHaveLength(3);
  // The middle column is the first agreed slot's day (2 days out, the seed's
  // `now() + 2 days`, read in the grid's own zone off the window data).
  expectMiddleColumnDay(headTexts);
  await expect(calendar.getByTestId("decision-calendar-agreed")).toContainText(
    "Slots the candidate agreed to",
  );
  const confirmLabel = (
    await calendar.getByTestId(`decision-schedule-confirm-${slot1}`).innerText()
  ).trim();
  const slotLabel = confirmLabel.replace(/^Confirm /, "");
  expect(slotLabel).toMatch(/\d{1,2}:\d{2}$/);
  expect(slotLabel.length).toBeLessThan(confirmLabel.length);
  await expect(calendar.getByTestId("decision-calendar-agreed")).toContainText(slotLabel);
  await expect(calendar.locator('[data-testid^="availability-highlight-"]')).toHaveCount(2);
  await expect(calendar.locator('[data-testid^="availability-resize-"]')).toHaveCount(0);
  const grid = calendar.getByTestId("availability-calendar");
  // Tab passes the grid in one stop — the named scroll region — and leaves.
  await grid.getByTestId("availability-next").focus();
  await page.keyboard.press("Tab");
  await expect(grid.getByTestId("availability-scroll-region")).toBeFocused();
  await page.keyboard.press("Tab");
  expect(
    await grid.evaluate((node) => node.contains(document.activeElement)),
    "focus left the calendar after the scroll region",
  ).toBe(false);
  await page.keyboard.press("Escape");
  await expect(calendar).toHaveCount(0);
  await expect(scheduleCard.getByTestId("decision-open")).toBeFocused();
  // Stacked over the decision panel: Esc once closes the calendar only.
  await page.goto(`/org/decisions?panel=schedule:${candidacyId}`);
  const decisionPanel = page.getByTestId("list-detail-panel");
  await expect(decisionPanel).toBeVisible();
  await expect(page.getByTestId("panel-body")).toHaveAttribute("aria-busy", "false");
  await decisionPanel.getByTestId("decision-open").click();
  await expect(page.getByTestId("decision-calendar-panel")).toBeVisible();
  // Radix re-ranks stacked layers in a later Scheduler task; until then the
  // decision panel still owns Escape and an early one closes it under the
  // calendar (`helpers/slide-over.ts`).
  await awaitUpperLayerOwnsEscape(page, page.getByTestId("decision-calendar-panel"));
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("decision-calendar-panel")).toHaveCount(0);
  await expect(decisionPanel).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(decisionPanel).toHaveCount(0);
  const calendarReread = await gripRead(page, "/org/calendar/window.data", enCommon.error);
  // Opened by key, so the door holds the focus the close returns.
  await scheduleCard.getByTestId("decision-open").focus();
  await page.keyboard.press("Enter");
  await expect(calendarPanel.getByTestId("availability-calendar")).toBeVisible();
  calendarReread.cut();
  await page
    .getByTestId("decision-calendar-panel")
    .getByTestId(`decision-schedule-confirm-${slot1}`)
    .click();
  // Radix retains multiple toasts, so select the intended one by copy.
  await expect(page.getByTestId("toast").filter({ hasText: "Confirmed " })).toBeVisible();
  await expect(page.getByTestId("decision-calendar-panel")).toHaveCount(0);
  await expect(page.getByTestId(`decision-card-schedule-${candidacyId}`)).toHaveCount(0);
  // The close returned focus to the card's door, and the card then left the
  // list with it: the tab panel takes the focus, as it does after a reply
  // sent from the chat.
  await expect(page.getByTestId("decisions-tab-panel")).toBeFocused();
  await expect.poll(() => calendarReread.dropped().length).toBeGreaterThanOrEqual(1);
  await calendarReread.pageKept();
  await expect(page.getByTestId("toast-action")).toHaveText("Undo");
  await page.getByTestId("toast-action").click();
  await expect(
    page.getByTestId("toast").filter({ hasText: "Confirmation cancelled." }),
  ).toBeVisible();

  // Undo cancels the chosen slot and returns the remaining accepted slot to the queue.
  await expect(page.getByTestId(`decision-schedule-confirm-${slot2}`)).toBeVisible();
  await expect.poll(() => calendarReread.dropped().length).toBeGreaterThanOrEqual(2);
  await calendarReread.pageKept();
  // The line is back: opened again, the calendar reads once and shows its
  // grid, with no Banner. The card now leads with the remaining slot, so the
  // read is of another window — told from the closed one's by its query.
  const closedWindows = new Set([...calendarReread.passed(), ...calendarReread.dropped()]);
  calendarReread.restore();
  await scheduleCard.getByTestId("decision-open").click();
  await expect(calendarPanel.getByTestId("availability-calendar")).toBeVisible();
  await expect(page.getByTestId("decision-calendar-read-failed")).toHaveCount(0);
  expect(calendarReread.passed().filter((query) => !closedWindows.has(query))).toHaveLength(1);
  await page.keyboard.press("Escape");
  await expect(calendarPanel).toHaveCount(0);
  await calendarReread.release();
  const slot1Status = await withDb(
    async (client) =>
      (
        await client.query<{ status: string }>("SELECT status FROM interview_slots WHERE id = $1", [
          slot1,
        ])
      ).rows[0]?.status,
  );
  expect(slot1Status).toBe("cancelled");

  // Confirm again (on the card this time), then undo from the durable record.
  await page.getByTestId(`decision-schedule-confirm-${slot2}`).click();
  await expect(page.getByTestId("toast").filter({ hasText: "Confirmed " }).last()).toBeVisible();
  await expect(page.getByTestId(`decision-card-schedule-${candidacyId}`)).toHaveCount(0);

  await page.goto("/org/decisions?tab=log");
  const record = page.getByTestId(`decided-record-${slot2}`);
  await expect(record).toBeVisible();
  await expect(record.getByTestId(`record-undo-${slot2}`)).toHaveText("Cancel confirmed schedule");
  await record.getByTestId(`record-undo-${slot2}`).click();
  await expect(record.getByTestId(`record-undo-question-${slot2}`)).toContainText(
    // copy-free: the question includes the seeded name and a variable slot.
    "This cancels the interview with Schedule Candidate on",
  );
  // The question carries the candidate's name: it folds inside the log (D-316).
  await expectTypedValuesFold(page, ["schedule-cancel-question"], slot2);
  await record.getByTestId(`record-undo-confirm-${slot2}`).click();
  await expect(
    page.getByTestId("toast").filter({ hasText: "The interview was cancelled." }),
  ).toBeVisible();
  await expect(page.getByTestId(`decided-record-${slot2}`)).toBeVisible();
  await expect(page.getByTestId(`record-undo-${slot2}`)).toHaveCount(0);
  // The rail's recent-history card repeats the chip: scope to the log row.
  const cancelledRecord = page.getByTestId(`decided-record-${slot2}:cancelled`);
  await expect(cancelledRecord).toBeVisible();
  await expect(cancelledRecord.getByTestId(`record-outcome-${slot2}:cancelled`)).toHaveText(
    "Interview cancelled",
  );
  const slot2Status = await withDb(
    async (client) =>
      (
        await client.query<{ status: string }>("SELECT status FROM interview_slots WHERE id = $1", [
          slot2,
        ])
      ).rows[0]?.status,
  );
  expect(slot2Status).toBe("cancelled");

  const slot3 = await withDb(
    async (client) =>
      (
        await client.query<{ id: string }>(
          `INSERT INTO interview_slots
             (organization_id, candidacy_id, starts_at, ends_at, status, candidate_response, responded_at)
           VALUES ($1, $2, now() + make_interval(days => 4),
                   now() + make_interval(days => 4, hours => 1),
                   'proposed', 'accepted', now()) RETURNING id`,
          [organizationId, candidacyId],
        )
      ).rows[0]?.id as string,
  );
  await page.goto(`/org/decisions/schedule/${candidacyId}`);
  await page.getByTestId(`decision-schedule-confirm-${slot3}`).click();
  await expect(page).toHaveURL(staffDecisionsUrl());
  await page
    .getByTestId("toast")
    .filter({ hasText: "Confirmed " })
    .last()
    .getByTestId("toast-action")
    .click();
  await expect(
    page.getByTestId("toast").filter({ hasText: "Confirmation cancelled." }).last(),
  ).toBeVisible();
  const slot3Status = await withDb(
    async (client) =>
      (
        await client.query<{ status: string }>("SELECT status FROM interview_slots WHERE id = $1", [
          slot3,
        ])
      ).rows[0]?.status,
  );
  expect(slot3Status).toBe("cancelled");
});

test("an unassigned member's queue is empty and the log is their only tab", async ({ page }) => {
  test.setTimeout(180_000);
  // A member without an assignment routes no schedule, advance,
  // or reply decisions regardless of organization-global fixtures. The
  // membership itself comes from the sign-in.
  await signInBoth(page, `decide-empty-${suffix}@example.com`, "Decide Empty");
  await page.goto("/org/decisions");
  await expect(page.getByTestId("decisions-empty")).toBeVisible();
  await expect(page.locator('[data-testid^="decisions-tab-"]')).toHaveCount(1);

  // Tab round trip: the empty face → log → back to the empty face.
  await page.getByTestId("decisions-tab-log").click();
  await expect(page).toHaveURL(staffDecisionsUrl("?tab=log"));
  await page.goto("/org/decisions");
  await expect(page.getByTestId("decisions-empty")).toBeVisible();

  // Seed for the last test of this file ("Paging history under a 300ms
  // delay…"), which reads the log's second page: eleven selection records
  // cross the ten-row page boundary. They are raw candidacy_transitions rows
  // whose actor is the decider (capture rows are PII-free and append-only, so
  // direct seeding is the e2e norm).
  const { subjectToken: deciderToken } = await scenePersonByEmail(deciderEmail);
  const pagerJobId = await seedJob(`Decide Pager ${suffix}`);
  await withDb((client) =>
    client.query(
      `INSERT INTO candidacy_transitions
         (organization_id, provenance, occurred_at, candidacy_id, subject_token, job_id,
          from_state, to_state, actor_token)
       SELECT $1, 'provided', now() - make_interval(mins => s.n), gen_random_uuid(),
              gen_random_uuid(), $2, 'applied', 'screening_passed', $3
         FROM generate_series(1, 11) AS s(n)`,
      [organizationId, pagerJobId, deciderToken],
    ),
  );
});

test("Dual sessions always open the staff list at /org/decisions even with ?realm=candidate", async ({
  page,
}) => {
  test.setTimeout(120_000);
  await signInBoth(page, `decide-org-path-${suffix}@example.com`, "Decide Org Path");

  await page.goto("/org/decisions");
  await expect(page).toHaveURL(/^https?:\/\/[^/]+\/org\/decisions$/);
  // An unassigned member's staff list: the empty face, the history tab, the staff shell's home.
  await expect(page.getByTestId("decisions-empty")).toBeVisible();
  await expect(page.getByTestId("decisions-tab-log")).toBeVisible();
  await expect(page.locator('nav a[href="/org"]').first()).toBeVisible();

  await page.goto("/org/decisions?realm=candidate");
  await expect(page.getByTestId("decisions-tab-log")).toBeVisible();
  await expect(page.locator('nav a[href="/org"]').first()).toBeVisible();

  // `/decisions` is the candidate's by path, whatever sessions the browser holds.
  await page.goto("/decisions");
  expect(new URL(page.url()).pathname).toBe("/decisions");
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
  await expect(page.locator('nav a[href="/org"]')).toHaveCount(0);
});

test("Ten decisions including a reasoned pass advance the panel and empty the queue without navigation", async ({
  page,
  browser,
}) => {
  test.setTimeout(240_000);
  const walkSuffix = randomUUID().slice(0, 8);
  const email = `panel-queue-${walkSuffix}@example.com`;
  await signInBoth(page, email, "Panel Queue Staff");
  const staff = await personByEmail(email);

  // Ten applied candidacies on one job = ten one-click advance decisions
  // (to Screening passed) with staggered arrival instants — the whole set fits the
  // queue's one page, newest arrival first, so the walk runs Queue10 → Queue01.
  const names = Array.from({ length: 10 }, (_, i) => `Queue${String(i + 1).padStart(2, "0")}`);
  const walkNames = [...names].reverse();
  const declineAt = 4;
  const declineName = walkNames[declineAt];
  if (!declineName) throw new Error("reasoned decline fixture is missing");
  const { jobId, declineCandidacyId } = await withDb(async (client) => {
    const id = await seedScenePublishedJob({
      organizationId: staff.organizationId,
      title: `Queue job ${walkSuffix}`,
      description: "Posting for the ten-decision queue.",
    });
    const requisition = await client.query<{ id: string }>(
      `INSERT INTO requisitions (organization_id, job_id) VALUES ($1, $2) RETURNING id`,
      [staff.organizationId, id],
    );
    // The queue exists only for FULL STAFF (org member, role ≠ evaluator),
    // and advance decisions route to the job's OWNERS
    // (job_staff_assignments) — an addressee-less decision never enters it.
    await client.query(
      `INSERT INTO job_staff_assignments (organization_id, job_id, person_id, role)
       VALUES ($1, $2, $3, 'owner')`,
      [staff.organizationId, id, staff.id],
    );
    let reasonedDeclineCandidacyId: string | undefined;
    for (const [i, name] of names.entries()) {
      const person = await client.query<{ id: string }>(
        `INSERT INTO persons (name, resume) VALUES ($1, $2) RETURNING id`,
        [
          `${name} ${walkSuffix}`,
          JSON.stringify({
            schemaVersion: CANDIDATE_PROFILE_VERSION,
            basics: { name: `${name} ${walkSuffix}` },
          }),
        ],
      );
      // The advance arm's waiting key for `applied` is `state_changed_at`;
      // stagger it explicitly so the queue order is the seed's, not the
      // insert timing's — Queue01 arrived first, Queue10 last (= page top).
      const candidacy = await client.query<{ id: string }>(
        `INSERT INTO candidacies
           (organization_id, requisition_id, person_id, state, applied_at, state_changed_at)
         VALUES ($1, $2, $3, 'applied',
                 now() - interval '1 hour' + $4 * interval '1 minute',
                 now() - interval '1 hour' + $4 * interval '1 minute')
         RETURNING id`,
        [staff.organizationId, requisition.rows[0]?.id, person.rows[0]?.id, i],
      );
      await seedApplicationGrant(client, staff.organizationId, person.rows[0]?.id as string);
      if (name === declineName) reasonedDeclineCandidacyId = candidacy.rows[0]?.id;
    }
    if (!reasonedDeclineCandidacyId) {
      throw new Error("reasoned decline candidacy was not seeded");
    }
    return { jobId: id, declineCandidacyId: reasonedDeclineCandidacyId };
  });
  await installPanelObservers(page);
  await page.goto("/org/decisions");
  await expect(page.getByTestId("pagination-range")).toContainText("10");

  const panelReads: string[] = [];
  page.on("request", (request) => {
    const url = request.url();
    if (url.includes(".data") && url.includes("_panel=1")) panelReads.push(url);
  });

  const firstCard = await firstAdvanceRef(page);
  const firstOpen = await prepareColdPanelOpen(
    page,
    `/org/decisions/advance/${firstCard}?_panel=1`,
    "routes/org-decision-detail",
    "document-load",
  );
  await page.goto(`/org/decisions?panel=advance:${firstCard}`);
  await expect(page.getByTestId("list-detail-panel")).toBeVisible();
  await expect(page.getByTestId("panel-body")).toHaveAttribute("aria-busy", "false");
  expect(await firstOpen.answered(), "the panel read the prepared /org/decisions URL").toBe(true);
  expect(await firstOpen.codeHeld(), "the detail route's code was in the document").toBe(true);
  // Newest arrival leads: the first row is Queue10, the latest to arrive.
  await expect(page.getByTestId("panel-title")).toHaveText(`${walkNames[0]} ${walkSuffix}`);
  // copy-free: first of ten seeded decisions.
  await expect(page.getByTestId("panel-position")).toHaveText("1/10");
  // copy-free: the transition joins two stage names.
  await expect(page.getByTestId("panel-sentence")).toContainText(
    "Selection started → Screening passed",
  );

  // --- AC9: the shared panel URL lands the same view in a fresh context ----
  const sharedUrl = page.url();
  const landingContext = await browser.newContext({
    locale: "en-US",
    storageState: await page.context().storageState(),
  });
  const landing = await landingContext.newPage();
  await landing.goto(sharedUrl);
  await expect(landing.locator("html")).toHaveAttribute("lang", "en");
  await expect(landing.getByTestId("list-detail-panel")).toBeVisible();
  await expect(landing.getByTestId("panel-body")).toHaveAttribute("aria-busy", "false");
  await expect(landing.getByTestId("panel-title")).toHaveText(`${walkNames[0]} ${walkSuffix}`);
  // copy-free: first of ten decisions in the copied session.
  await expect(landing.getByTestId("panel-position")).toHaveText("1/10");
  await landingContext.close();

  const panel = page.getByTestId("list-detail-panel");
  await panel.getByTestId("decision-advance-decline").click();
  const declineFace = page.locator("[data-confirm-popover]");
  await expect(declineFace).toBeVisible();
  await expect(panel.locator("[data-confirm-armed]")).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(declineFace).toHaveCount(0);
  await expect(page.getByTestId("list-detail-panel")).toBeVisible();
  // A deep-linked panel has no opening door to return focus to: the close
  // lands on the heading that names the page, so the place is read and the
  // next Tab enters the page. Focus sits on the body from
  // the moment the panel leaves until the return runs — so the close waits
  // for the return itself, and the read comes after it.
  await closeLayerAndAwaitFocusReturn(panel, () => page.keyboard.press("Escape"));
  await expect(page).not.toHaveURL(/panel=/);
  await expect(page.getByRole("heading", { level: 1 })).toBeFocused();

  // Read the latency budget from the page so this test and the UI share a limit.
  panelReads.length = 0;
  const budgetOpen = await prepareColdPanelOpen(
    page,
    `/org/decisions/advance/${firstCard}?_panel=1`,
    "routes/org-decision-detail",
    "document-load",
  );
  await page.goto(`/org/decisions?panel=advance:${firstCard}`);
  await expect(page.getByTestId("panel-body")).toHaveAttribute("aria-busy", "false");
  expect(await budgetOpen.answered(), "the panel read the prepared /org/decisions URL").toBe(true);
  expect(await budgetOpen.codeHeld(), "the detail route's code was in the document").toBe(true);
  await expect(page.getByTestId("panel-body")).toHaveAttribute("data-walk-warm", "true");
  const budgetMs = Number(
    await page.getByTestId("panel-body").getAttribute("data-latency-budget-ms"),
  );
  expect(budgetMs).toBeGreaterThan(0);

  // --- ② The pure-walk cache proof: step to the warm neighbor and back —
  // each landed target was read EXACTLY once (its prefetch), the step
  // itself issued no request for it.
  const readCountFor = (ref: string) => panelReads.filter((url) => url.includes(ref)).length;
  const landedRef = () => (new URL(page.url()).searchParams.get("panel") ?? "").split(":")[1] ?? "";
  const firstRef = landedRef();
  await page.getByTestId("panel-next").click();
  await expect(page.getByTestId("panel-title")).toHaveText(`${walkNames[1]} ${walkSuffix}`);
  await expect(page.getByTestId("panel-body")).toHaveAttribute("aria-busy", "false");
  const secondRef = landedRef();
  expect(secondRef).not.toBe("");
  expect(readCountFor(secondRef)).toBe(1);
  await expect(page.getByTestId("panel-body")).toHaveAttribute("data-walk-warm", "true");
  await page.getByTestId("panel-prev").click();
  await expect(page.getByTestId("panel-title")).toHaveText(`${walkNames[0]} ${walkSuffix}`);
  await expect(page.getByTestId("panel-body")).toHaveAttribute("aria-busy", "false");
  expect(readCountFor(firstRef)).toBe(1);
  await expect(page.getByTestId("panel-body")).toHaveAttribute("data-walk-warm", "true");

  await delayResidentReads(page);
  for (const [i, name] of walkNames.entries()) {
    await expect(page.getByTestId("panel-title")).toHaveText(`${name} ${walkSuffix}`);
    await expect(page.getByTestId("panel-body")).toHaveAttribute("data-walk-warm", "true");
    if (i === declineAt) {
      await page.getByTestId("list-detail-panel").getByTestId("decision-advance-decline").click();
      // The kind radio lives only on the open portal face — page-scoped is unique.
      await page.getByTestId("decision-decline-kind-requirements_unmet").check();
      await page.getByTestId("decision-advance-decline-confirm").click();
    } else {
      await page.getByTestId("list-detail-panel").getByTestId("decision-advance-pass").click();
    }
    if (i < walkNames.length - 1) {
      // The confirm auto-advances to the row that was next at confirm time.
      await expect(page.getByTestId("panel-title")).toHaveText(`${walkNames[i + 1]} ${walkSuffix}`);
      await expect(page.getByTestId("panel-body")).toHaveAttribute("aria-busy", "false");
    }
  }
  await expect(page.getByTestId("list-detail-panel")).toHaveCount(0);
  await expect(page).not.toHaveURL(/panel=/);
  await expect(page.getByTestId("decisions-tab-empty")).toBeVisible();

  // --- The flagship number: ZERO scrim appearances across the whole loop.
  // A document navigation would set this counter up again at 0, so it does not
  // show here: the two counts of measures below would come out short instead.
  // The pending face never appeared either (①): every transition
  // landed inside the budget's blank grace.
  expect(await page.evaluate(() => (window as { __scrimCount?: number }).__scrimCount)).toBe(0);
  expect(await page.evaluate(() => (window as { __pendingCount?: number }).__pendingCount)).toBe(0);

  // --- ③ The measures: two pure-walk steps and nine advances (the tenth
  // decide closes — nothing to measure). Median within the DOM-declared
  // budget; the ×5 ceiling catches order-of-magnitude regressions without
  // betting the nightly on CI variance.
  const measured = await page.evaluate(() => ({
    steps: performance.getEntriesByName("mw:panel:step", "measure").map((entry) => entry.duration),
    advances: performance
      .getEntriesByName("mw:panel:advance", "measure")
      .map((entry) => entry.duration),
  }));
  expect(measured.steps.length).toBe(2);
  expect(measured.advances.length).toBe(9);
  const median = (values: number[]): number => {
    const sorted = [...values].sort((a, b) => a - b);
    const middleIndex = Math.floor(sorted.length / 2);
    return sorted[middleIndex] ?? Number.POSITIVE_INFINITY;
  };
  expect(median(measured.steps)).toBeLessThanOrEqual(budgetMs);
  expect(median(measured.advances)).toBeLessThanOrEqual(budgetMs);
  expect(Math.max(...measured.steps, ...measured.advances)).toBeLessThanOrEqual(budgetMs * 5);
  // The distribution rides the report for observation (OQ5).
  console.log(
    `mw:panel:step=${measured.steps.map((v) => v.toFixed(1)).join(",")} ` +
      `mw:panel:advance=${measured.advances.map((v) => v.toFixed(1)).join(",")} budget=${budgetMs}`,
  );

  // All ten decisions were real writes on THIS seeded job: nine advanced,
  // one declined WITH its recorded reason (the reasoned-decline choke,
  // ADR-0137). The serial project shares its organization with earlier
  // journeys, so the job/candidacy identity and active predicate are part of
  // the assertion rather than test-suite-global cleanup.
  const advanced = await withDb(
    async (client) =>
      (
        await client.query<{ n: string }>(
          `SELECT count(*) AS n
             FROM candidacies c
             JOIN requisitions r
               ON r.organization_id = c.organization_id AND r.id = c.requisition_id
            WHERE c.organization_id = $1
              AND r.job_id = $2
              AND c.state = 'screening_passed'`,
          [staff.organizationId, jobId],
        )
      ).rows[0]?.n,
  );
  expect(advanced).toBe("9");
  const declined = await withDb(
    async (client) =>
      (
        await client.query<{ state: string; kind: string }>(
          `SELECT c.state, d.kind
             FROM candidacies c
             JOIN requisitions r
               ON r.organization_id = c.organization_id AND r.id = c.requisition_id
             JOIN match_declines d
               ON d.organization_id = c.organization_id
              AND d.person_id = c.person_id
              AND d.job_id = r.job_id
            WHERE c.organization_id = $1
              AND r.job_id = $2
              AND c.id = $3
              AND c.state = 'declined'
              AND d.released_at IS NULL
              AND d.lapsed_at IS NULL`,
          [staff.organizationId, jobId, declineCandidacyId],
        )
      ).rows,
  );
  expect(declined).toEqual([{ state: "declined", kind: "requirements_unmet" }]);

  const decidedId = await withDb(
    async (client) =>
      (
        await client.query<{ id: string }>(
          `SELECT c.id
             FROM candidacies c
             JOIN requisitions r
               ON r.organization_id = c.organization_id AND r.id = c.requisition_id
            WHERE c.organization_id = $1
              AND r.job_id = $2
              AND c.state = 'screening_passed'
            LIMIT 1`,
          [staff.organizationId, jobId],
        )
      ).rows[0]?.id as string,
  );
  await page.goto(`/org/decisions/advance/${decidedId}`);
  await expect(page.getByTestId("decision-fold")).toBeVisible();
  await expect(page.getByTestId("fold-state-chip")).toBeVisible();
  await expect(page.getByTestId("fold-room-door")).toBeVisible();
  await expect(page.getByTestId("fold-log-door")).toBeVisible();
  await expect(page.getByTestId("decision-advance-pass")).toHaveCount(0);
  await expect(page.getByTestId("decision-advance-decline")).toHaveCount(0);
  await expect(page.getByTestId("decision-zone")).toHaveCount(0);
});

/**
 * Three applied candidacies on one job this member owns: three one-click
 * advance decisions, the last seeded arriving last (= highest of the three).
 */
async function seedAppliedQueue(
  staff: { id: string; organizationId: string },
  label: string,
  walkSuffix: string,
): Promise<{ candidacyId: string; personId: string; name: string }[]> {
  return await withDb(async (client) => {
    const jobId = await seedScenePublishedJob({
      organizationId: staff.organizationId,
      title: `${label} job ${walkSuffix}`,
      description: "A posting for a walk on the decision queue.",
    });
    const requisition = await client.query<{ id: string }>(
      `INSERT INTO requisitions (organization_id, job_id) VALUES ($1, $2) RETURNING id`,
      [staff.organizationId, jobId],
    );
    await client.query(
      `INSERT INTO job_staff_assignments (organization_id, job_id, person_id, role)
       VALUES ($1, $2, $3, 'owner')`,
      [staff.organizationId, jobId, staff.id],
    );
    const rows: { candidacyId: string; personId: string; name: string }[] = [];
    for (let i = 0; i < 3; i += 1) {
      const name = `${label}${i + 1} ${walkSuffix}`;
      const person = await client.query<{ id: string }>(
        `INSERT INTO persons (name, resume) VALUES ($1, $2) RETURNING id`,
        [name, JSON.stringify({ schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name } })],
      );
      const personId = person.rows[0]?.id as string;
      // The job drew the candidate (a card the sweep released unanswered), so
      // the organization met them and the room's Keep on hand accepts them.
      await client.query(
        `INSERT INTO match_cards (person_id, job_id, organization_id, round, position, released_at)
         VALUES ($1, $2, $3, 1, 0, now())`,
        [personId, jobId, staff.organizationId],
      );
      const candidacy = await client.query<{ id: string }>(
        `INSERT INTO candidacies
           (organization_id, requisition_id, person_id, state, applied_at, state_changed_at)
         VALUES ($1, $2, $3, 'applied',
                 now() - interval '1 hour' + $4 * interval '1 minute',
                 now() - interval '1 hour' + $4 * interval '1 minute')
         RETURNING id`,
        [staff.organizationId, requisition.rows[0]?.id, personId, i],
      );
      await seedApplicationGrant(client, staff.organizationId, personId);
      rows.push({ candidacyId: candidacy.rows[0]?.id as string, personId, name });
    }
    return rows;
  });
}

test("Advance, move again and close before the URL catches up without losing the pending list refresh (D-383, D-374)", async ({
  page,
}) => {
  test.setTimeout(120_000);
  const walkSuffix = randomUUID().slice(0, 8);
  const email = `panel-close-${walkSuffix}@example.com`;
  await signInBoth(page, email, "Panel Close Staff");
  const staff = await personByEmail(email);
  const seeded = await seedAppliedQueue(staff, "Close", walkSuffix);
  const candidacyIds = seeded.map((row) => row.candidacyId);
  const decided = candidacyIds[2];
  if (decided === undefined) throw new Error("candidacy seed failed");

  // The decision panel's entrance is its deep link.
  await page.goto(`/org/decisions?panel=advance:${decided}`);
  const panel = page.getByTestId("list-detail-panel");
  await expect(panel).toBeVisible();
  await expect(page.getByTestId("panel-body")).toHaveAttribute("aria-busy", "false");
  await expectHydrated(page);
  const queue = page.getByTestId("decisions-queue");
  const mine = (id: string) => queue.getByTestId(`decision-card-advance-${id}`);
  for (const id of candidacyIds) await expect(mine(id)).toHaveCount(1);
  // The decision's own read of the list passes: the panel's move may wait
  // for it (D-128). The refresh asked after that move is the one held.
  const reads = await holdListReads(page, "/org/decisions", { letThrough: 1 });
  const face = await watchPanelFace(page);

  // Warm first: a read still out at the decision would hold the panel's move
  // until it returned (D-128), and the write's re-read would then land.
  await expect(page.getByTestId("panel-body")).toHaveAttribute("data-walk-warm", "true");
  // From here the panel's own reads are slow too: a move that waited on one
  // of them would show the scrim.
  await delayResidentReads(page);
  const startedAtDecision = reads.started();
  await panel.getByTestId("decision-advance-pass").click();
  // The next person is up: the answer came back and the panel moved on.
  await expect(page).not.toHaveURL(new RegExp(`panel=advance(:|%3A)${decided}`));
  await expect(page).toHaveURL(/panel=advance/);
  // Two reads since the decision: the write's own re-read (dropped by the
  // panel's move, or delivered when that move waited for a read, D-128) and
  // the refresh the panel asked for after it — still out, held above, with a
  // neighbor's read out beside it.
  await expect.poll(() => [reads.started() - startedAtDecision, reads.out()]).toEqual([2, 1]);
  await face.untilReadsAreOnTheirWayBack();
  const atStep = { started: reads.started() };
  // A step to the neighbor is drawn at the press: the position changes while
  // the URL still names the person the panel moved to by itself.
  const positionBefore = await face.now();
  const urlBefore = new URL(page.url()).searchParams.get("panel");
  await face.mark();
  const next = page.getByTestId("panel-next");
  await ((await next.isEnabled()) ? next : page.getByTestId("panel-prev")).click();
  await expect(page.getByTestId("panel-position")).not.toHaveText(positionBefore);
  const positionAfter = await face.now();
  expect(new URL(page.url()).searchParams.get("panel")).toBe(urlBefore);
  // Esc, pressed before the URL caught up with the step, is drawn at once too.
  await page.keyboard.press("Escape");
  await expect(panel).toHaveCount(0);
  expect(new URL(page.url()).searchParams.get("panel")).toBe(urlBefore);
  expect(await reads.scrims()).toBe(0);
  reads.release();

  // The passed person's row leaves: the refresh was not dropped by either
  // hand, so the read that was out is the one that reaches its answer.
  await expect(mine(decided)).toHaveCount(0);
  await expect(mine(candidacyIds[0] as string)).toHaveCount(1);
  await expect(mine(candidacyIds[1] as string)).toHaveCount(1);
  await expect(page).not.toHaveURL(/[?&]panel=/);
  const stepping = await face.landing(positionAfter, null);
  const closing = await face.landing("closed", null);
  expect(stepping.faceAt).not.toBeNull();
  expect(closing.faceAt).not.toBeNull();
  expect(closing.urlAt).not.toBeNull();
  expect(stepping.faceAt as number).toBeLessThan(closing.faceAt as number);
  expect(closing.faceAt as number).toBeLessThan(closing.urlAt as number);
  expect(closing.faceLeftAfter).toBe(false);
  // Nothing was asked again, so nothing was dropped: a refresh the hand had
  // cut would have been read once more (D-374). (How the read that was out
  // ENDED is not asked of the browser here: the URL's own move follows its
  // answer at once, and the browser can report an answered read whose
  // connection that move closed as failed.)
  await expect.poll(() => reads.out()).toBe(0);
  expect(reads.started()).toBe(atStep.started);
  await expect.poll(() => face.readsInFlight()).toBe(0);
  // The decision's own move, the step and the close: no scrim on any of them.
  expect(await reads.scrims()).toBe(0);
  const stillApplied = await withDb(
    async (client) =>
      (
        await client.query<{ count: string }>(
          `SELECT count(*) AS count FROM candidacies WHERE id = ANY($1) AND state = 'applied'`,
          [candidacyIds],
        )
      ).rows[0]?.count,
  );
  expect(stillApplied).toBe("2");
});

test("Open another candidate before the URL catches up after advancing or keeping someone on hand (D-390)", async ({
  page,
}) => {
  test.setTimeout(120_000);
  const walkSuffix = randomUUID().slice(0, 8);
  const email = `panel-door-${walkSuffix}@example.com`;
  await signInBoth(page, email, "Panel Door Staff");
  const staff = await personByEmail(email);
  const [lowest, middle, decided] = (await seedAppliedQueue(staff, "Door", walkSuffix)) as [
    { candidacyId: string; personId: string; name: string },
    { candidacyId: string; personId: string; name: string },
    { candidacyId: string; personId: string; name: string },
  ];

  await page.goto(`/org/decisions?panel=advance:${decided.candidacyId}`);
  const panel = page.getByTestId("list-detail-panel");
  await expect(panel).toBeVisible();
  await expectHydrated(page);
  const queue = page.getByTestId("decisions-queue");
  const mine = (id: string) => queue.getByTestId(`decision-card-advance-${id}`);
  const personDoor = (id: string) => mine(id).getByTestId("person-ref-chip").first();
  const panelParam = () => new URL(page.url()).searchParams.get("panel");
  const reads = await holdListReads(page, "/org/decisions", { letThrough: 1 });
  const face = await watchPanelFace(page);
  await expect(page.getByTestId("panel-body")).toHaveAttribute("data-walk-warm", "true");
  await delayResidentReads(page);
  const startedAtDecision = reads.started();
  await panel.getByTestId("decision-advance-pass").click();
  await expect(page).not.toHaveURL(new RegExp(`panel=advance(:|%3A)${decided.candidacyId}`));
  await expect.poll(() => [reads.started() - startedAtDecision, reads.out()]).toEqual([2, 1]);
  await face.untilReadsAreOnTheirWayBack();
  const atClose = { started: reads.started(), panel: panelParam() };
  await page.keyboard.press("Escape");
  await expect(panel).toHaveCount(0);

  // A card's person door, pressed before the URL caught up with the close:
  // that person's panel is drawn at the press and reads on its own, with the
  // list's read still out and nothing asked again.
  await personDoor(lowest.candidacyId).click();
  await expect(panel).toBeVisible();
  await expect(page.getByTestId("panel-title")).toHaveText(lowest.name);
  expect(panelParam()).toBe(atClose.panel);
  expect(reads.out()).toBe(1);
  expect(reads.started()).toBe(atClose.started);
  expect(await reads.scrims()).toBe(0);
  reads.release();

  await expect(mine(decided.candidacyId)).toHaveCount(0);
  await expect.poll(panelParam).toBe(lowest.personId);
  await expect.poll(() => face.readsInFlight()).toBe(0);
  expect(await reads.scrims()).toBe(0);

  // The same from a hand in the room: Keep on hand, Esc, another card's door —
  // this time the rooms' own reads are the ones still out.
  await expect(page.getByTestId("panel-body")).toHaveAttribute("aria-busy", "false");
  const releaseRooms = await holdResidentReads(page);
  await panel.getByTestId(`watchlist-toggle-${lowest.personId}`).click();
  await face.untilReadsAreOnTheirWayBack();
  await page.keyboard.press("Escape");
  await expect(panel).toHaveCount(0);
  await personDoor(middle.candidacyId).click();
  await expect(panel).toBeVisible();
  expect(panelParam()).toBe(lowest.personId);
  expect(await reads.scrims()).toBe(0);
  releaseRooms();

  await expect(page.getByTestId("panel-title")).toHaveText(middle.name);
  await expect.poll(panelParam).toBe(middle.personId);
  await expect.poll(() => face.readsInFlight()).toBe(0);
  expect(await reads.scrims()).toBe(0);
});

test("Opening a job reference preserves the panel and URL through auto-advance without a scrim", async ({
  page,
}) => {
  test.setTimeout(120_000);
  const refSuffix = randomUUID().slice(0, 8);
  const email = `panel-reference-${refSuffix}@example.com`;
  await signInBoth(page, email, "Panel Reference Staff");
  const staff = await personByEmail(email);

  const names = [`ReferenceA ${refSuffix}`, `ReferenceB ${refSuffix}`] as const;
  await withDb(async (client) => {
    const jobId = await seedScenePublishedJob({
      organizationId: staff.organizationId,
      title: `Reference job ${refSuffix}`,
      description: "Posting for the job reference panel.",
    });
    // The brief the reference face shows (meet filled, decline empty — the
    // empty section must keep its heading).
    await client.query(
      `INSERT INTO job_briefs (organization_id, job_id, meet_criteria, talking_points, version)
       VALUES ($1, $2, $3, $4, 1)`,
      [
        staff.organizationId,
        jobId,
        `Can explain operations experience in their own words ${refSuffix}`,
        "On-call shifts rotate",
      ],
    );
    const requisition = await client.query<{ id: string }>(
      `INSERT INTO requisitions (organization_id, job_id) VALUES ($1, $2) RETURNING id`,
      [staff.organizationId, jobId],
    );
    await client.query(
      `INSERT INTO job_staff_assignments (organization_id, job_id, person_id, role)
       VALUES ($1, $2, $3, 'owner')`,
      [staff.organizationId, jobId, staff.id],
    );
    for (const [i, name] of names.entries()) {
      const person = await client.query<{ id: string }>(
        `INSERT INTO persons (name, resume) VALUES ($1, $2) RETURNING id`,
        [name, JSON.stringify({ schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name } })],
      );
      await client.query(
        `INSERT INTO candidacies
           (organization_id, requisition_id, person_id, state, applied_at, state_changed_at)
         VALUES ($1, $2, $3, 'applied',
                 now() - interval '1 hour' + $4 * interval '1 minute',
                 now() - interval '1 hour' + $4 * interval '1 minute')`,
        [staff.organizationId, requisition.rows[0]?.id, person.rows[0]?.id, i],
      );
      await seedApplicationGrant(client, staff.organizationId, person.rows[0]?.id as string);
    }
  });

  await installPanelObservers(page);
  await page.goto("/org/decisions");
  await expect(page.getByTestId("pagination-range")).toContainText("2");

  // A warm panel should reuse the reference it already loaded.
  const referenceReads: string[] = [];
  page.on("request", (request) => {
    if (request.url().includes("/reference")) referenceReads.push(request.url());
  });

  const referenceWalkFirst = await firstAdvanceRef(page);
  const referenceOpen = await prepareColdPanelOpen(
    page,
    `/org/decisions/advance/${referenceWalkFirst}?_panel=1`,
    "routes/org-decision-detail",
    "document-load",
  );
  await page.goto(`/org/decisions?panel=advance:${referenceWalkFirst}`);
  // The observers are set up again in every document, so a reload would put
  // their counts back to 0. This marker lives in the present document only.
  await page.evaluate(() => {
    (window as { __sameDocument?: boolean }).__sameDocument = true;
  });
  const panel = page.getByTestId("list-detail-panel");
  await expect(panel).toBeVisible();
  await expect(page.getByTestId("panel-body")).toHaveAttribute("aria-busy", "false");
  expect(await referenceOpen.answered(), "the panel read the prepared /org/decisions URL").toBe(
    true,
  );
  expect(await referenceOpen.codeHeld(), "the detail route's code was in the document").toBe(true);
  await expect(page.getByTestId("panel-title")).toHaveText(names[1]);

  // The panel reads the reference once as it warms, before the user opens the reference.
  await expect(page.getByTestId("panel-body")).toHaveAttribute("data-walk-warm", "true");
  await expect(panel.getByTestId("job-reference-open")).toHaveAttribute(
    "data-reference-warm",
    "true",
  );
  expect(referenceReads.length).toBe(1);

  // Mark the panel's DOM node and scroll it: the reference round-trip must
  // move neither (portal rendering — the host layer is untouched).
  const urlBeforeReference = page.url();
  await panel.evaluate((el) => {
    (el as HTMLElement).dataset.panelMarker = "held";
    el.scrollTop = 120;
  });
  const scrollBefore = await panel.evaluate((el) => el.scrollTop);

  // Open the reference (keyboard) → the warm data renders synchronously:
  // no new request, no pending face.
  await panel.getByTestId("job-reference-open").focus();
  await page.keyboard.press("Enter");
  const reference = page.getByTestId("job-reference-panel");
  await expect(reference).toBeVisible();
  await expect(page.getByTestId("job-reference-body")).toHaveAttribute("aria-busy", "false");
  await expect(page.getByTestId("job-reference-title")).toHaveText(`Reference job ${refSuffix}`);
  expect(referenceReads.length).toBe(1);
  // Brief first (meet text seeded, decline keeps its heading while empty),
  // then the published posting.
  await expect(page.getByTestId("job-reference-section-meetCriteria")).toContainText(
    `Can explain operations experience in their own words ${refSuffix}`,
  );
  await expect(page.getByTestId("job-reference-section-declineCriteria")).toContainText(
    "Not written yet",
  );
  // copy-free: version number of the seeded brief.
  await expect(page.getByTestId("job-reference-brief-version")).toHaveText("v1");
  await expect(
    page.getByTestId("job-reference-panel").getByTestId("posting-preview"),
  ).toBeVisible();

  // Escape: the reference alone closes; focus returns to its trigger; the
  // panel's DOM node, scroll position and URL are exactly as before.
  await awaitUpperLayerOwnsEscape(page, reference);
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("job-reference-panel")).toHaveCount(0);
  await expect(panel).toBeVisible();
  await expect(panel.getByTestId("job-reference-open")).toBeFocused();
  expect(await panel.evaluate((el) => (el as HTMLElement).dataset.panelMarker)).toBe("held");
  expect(await panel.evaluate((el) => el.scrollTop)).toBe(scrollBefore);
  expect(page.url()).toBe(urlBeforeReference);

  // The reference stays open while `j` walks the panel under it
  // to the next candidate of the same job, and that redraw takes the door the
  // reference was opened from. Closed, focus is on the panel's own frame —
  // read by its title, the candidate — and not on `body` behind an open
  // panel (D-373). `k` walks back so the decisions below start where they did.
  await page.keyboard.press("Enter");
  await expect(reference).toBeVisible();
  await awaitUpperLayerOwnsEscape(page, reference);
  await page.keyboard.press("j");
  await expect(page.getByTestId("panel-title")).toHaveText(names[0]);
  await expect(page.getByTestId("panel-body")).toHaveAttribute("data-walk-warm", "true");
  await expect(reference).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("job-reference-panel")).toHaveCount(0);
  await expect(panel).toBeFocused();
  await page.keyboard.press("k");
  await expect(page.getByTestId("panel-title")).toHaveText(names[1]);
  await expect(page.getByTestId("panel-body")).toHaveAttribute("data-walk-warm", "true");

  await delayResidentReads(page);
  await panel.getByTestId("decision-advance-pass").click();
  await expect(page.getByTestId("panel-title")).toHaveText(names[0]);
  // Wait for the panel to warm again after refreshing the first decision.
  // The candidate test in decisions.spec.ts covers deciding while
  // that read is still in progress.
  await expect(page.getByTestId("panel-body")).toHaveAttribute("data-walk-warm", "true");
  await panel.getByTestId("decision-advance-pass").click();
  await expect(page.getByTestId("list-detail-panel")).toHaveCount(0);
  await expect(page).not.toHaveURL(/panel=/);
  expect(
    await page.evaluate(() => (window as { __sameDocument?: boolean }).__sameDocument),
    "no document navigation since the panel opened",
  ).toBe(true);
  expect(await page.evaluate(() => (window as { __scrimCount?: number }).__scrimCount)).toBe(0);
  expect(await page.evaluate(() => (window as { __pendingCount?: number }).__pendingCount)).toBe(0);
});

test("Open chat over the queue and panel, dismiss with Escape and send a reply to clear the card", async ({
  page,
}) => {
  test.setTimeout(120_000);
  const { personId } = await signInDecider(page);
  const jobId = await seedJob(`Decide Chat ${suffix}`);
  const candidate = await seedPerson("Chat Candidate", `decide-chat-${suffix}@example.com`);
  const bodies = [
    "Hello, I saw your job posting and wanted to get in touch.",
    "Thank you for applying. We will review your documents.",
    "Please give us a moment to compare available times.",
    "When are you available next week?",
  ];
  // The decider owns the job (the reply arm's addressee while the thread is
  // unassigned); the candidate spoke last, so the card is in the queue.
  const threadId = await withDb(async (client) => {
    await client.query(
      `INSERT INTO job_staff_assignments (organization_id, job_id, person_id, role)
       VALUES ($1, $2, $3, 'owner') ON CONFLICT DO NOTHING`,
      [organizationId, jobId, personId],
    );
    const thread = await client.query<{ id: string }>(
      `INSERT INTO threads (organization_id, subject_kind, subject_ref) VALUES ($1, 'job', $2) RETURNING id`,
      [organizationId, jobId],
    );
    const id = thread.rows[0]?.id;
    if (id === undefined) throw new Error("thread seed failed");
    // The chat's first topic opens at its birth (one chat per pair, jobs as topics).
    await client.query(
      `INSERT INTO thread_topics (organization_id, thread_id, kind, ref, opened_at)
       SELECT organization_id, id, 'job', subject_ref, created_at FROM threads WHERE id = $1`,
      [id],
    );
    await client.query(
      `INSERT INTO thread_participants (organization_id, thread_id, person_id, role)
       VALUES ($1, $2, $3, 'candidate'), ($1, $2, $4, 'employer')`,
      [organizationId, id, candidate.id, personId],
    );
    // The chat title names the candidate only under a full grant (ADR-0200);
    // this walk's world has the person's explicit consent.
    await seedApplicationGrant(client, organizationId, candidate.id);
    const senders = [candidate.id, personId, personId, candidate.id];
    const origins = ["human", "human", "agent", "human"];
    for (const [index, body] of bodies.entries()) {
      // Strictly increasing instants: the (created_at, id) order is the seed order.
      await client.query(
        `INSERT INTO messages (organization_id, thread_id, sender_person_id, origin, body, created_at)
         VALUES ($1, $2, $3, $4, $5, now() - make_interval(secs => $6))`,
        [organizationId, id, senders[index], origins[index], body, bodies.length - index],
      );
    }
    return id;
  });

  await page.goto("/org/decisions?tab=reply");
  const card = page.getByTestId(`decision-card-reply-${threadId}`);
  await expect(card).toBeVisible();
  // The door is a Button whose handler arrives with hydration: a press on
  // the server-rendered button opens nothing.
  await expectHydrated(page);

  // The chat's read is cut off at the first press of the door,
  // with a reply half typed on the card. The page and the typed reply stay,
  // the panel opens under its title and says so where the messages go — never
  // "not found" — and read again, the messages and the reply form arrive.
  const typed = `Draft reply ${suffix}`;
  await card.getByTestId("decision-reply-body").fill(typed);
  const chatPanel = page.getByTestId("decision-chat-panel");
  await walkCutCardRead(page, {
    errors: enCommon.error,
    readPath: `/messages/${threadId}/window.data`,
    open: async () => {
      await card.getByTestId("decision-open").focus();
      await page.keyboard.press("Enter");
    },
    banner: "decision-chat-read-failed",
    kept: async () => {
      await expect(chatPanel).toBeVisible();
      await expect(page.getByTestId("decision-chat-title")).toHaveText(
        // copy-free: the chat title includes the seeded name.
        "Chat with Chat Candidate",
      );
      await expect(page.getByTestId("decision-chat-body")).toHaveAttribute("aria-busy", "false");
      await expect(page.getByTestId("decision-chat-not-found")).toHaveCount(0);
      await expect(page.getByTestId("decision-chat-messages")).toHaveCount(0);
      await expect(card.getByTestId("decision-reply-body")).toHaveValue(typed);
      await expect(page).toHaveURL(staffDecisionsUrl("?tab=reply"));
    },
    contentShown: async () => {
      await expect(page.getByTestId("decision-chat-messages").locator("li")).toHaveCount(3);
      await expect(chatPanel.getByTestId("decision-reply-body")).toBeVisible();
      await expect(chatPanel.getByTestId("slide-over-close")).toBeFocused();
    },
  });
  // The chip is another door than the one the chat returns the focus to, and
  // it is opened by key: the walk goes on once that return has run
  // (`helpers/slide-over.ts`).
  await closeLayerAndAwaitFocusReturn(chatPanel, () => page.keyboard.press("Escape"));
  await expect(card.getByTestId("decision-reply-body")).toHaveValue(typed);

  // The same for the job reference, opened from the card's job
  // chip with the reply still half typed. The page and the reply stay, the
  // panel opens and says so where the brief goes — never "not found", never
  // the progress mark — and read again, the job arrives: one read for the
  // press of the chip, one for the press of the hand.
  const referencePanel = page.getByTestId("job-reference-panel");
  await walkCutCardRead(page, {
    errors: enCommon.error,
    readPath: `/jobs/${jobId}/reference.data`,
    open: async () => {
      await card.getByTestId("job-ref-chip").focus();
      await page.keyboard.press("Enter");
    },
    banner: "job-reference-read-failed",
    kept: async () => {
      await expect(referencePanel).toBeVisible();
      await expect(page.getByTestId("job-reference-body")).toHaveAttribute("aria-busy", "false");
      await expect(page.getByTestId("job-reference-not-found")).toHaveCount(0);
      await expect(page.getByTestId("job-reference-posting")).toHaveCount(0);
      await expect(referencePanel.getByTestId("slide-over-expand")).toHaveAttribute(
        "href",
        `/jobs/${jobId}`,
      );
      await expect(card.getByTestId("decision-reply-body")).toHaveValue(typed);
      await expect(page).toHaveURL(staffDecisionsUrl("?tab=reply"));
    },
    contentShown: async () => {
      await expect(page.getByTestId("job-reference-title")).toHaveText(`Decide Chat ${suffix}`);
      await expect(page.getByTestId("job-reference-posting")).toBeVisible();
      await expect(referencePanel.getByTestId("slide-over-close")).toBeFocused();
    },
  });
  await page.keyboard.press("Escape");
  await expect(referencePanel).toHaveCount(0);
  await expect(card.getByTestId("decision-reply-body")).toHaveValue(typed);
  await card.getByTestId("decision-reply-body").fill("");

  await test.step("Screen readers announce Home and the pending count once in English and Japanese", async () => {
    // A language change must translate both parts of the accessible name.
    // A separate live region would announce the same pending work twice.
    const nav = page.getByTestId("shell-nav");
    const homeLink = nav.locator('a[href="/org"]');
    async function checkHome(locale: "en" | "ja", name: RegExp) {
      await expect(page.locator("html")).toHaveAttribute("lang", locale);
      await expectHydrated(page);
      await expect(card).toBeVisible();
      await expect(homeLink).toHaveAccessibleName(name);
      await expect(page.getByTestId("shell-badge-decisions")).not.toHaveAttribute("role", /.*/);
      await expect(nav.locator('[role="status"]')).toHaveCount(0);
    }
    const english = /^Home\s*(?:1 pending item|(?:[2-9]|[1-9]\d+) pending items)$/;
    await checkHome("en", english);
    for (const locale of ["ja", "en"] as const) {
      await page.getByTestId("shell-context-trigger").click();
      await page.getByTestId("shell-language-toggle").click();
      await page.getByTestId(`shell-locale-option-${locale}`).click();
      await checkHome(locale, locale === "ja" ? /^ホーム\s*未処理\d+件$/ : english);
      const cookies = await page.context().cookies();
      expect(cookies.find((cookie) => cookie.name === "mw_locale")?.value).toBe(locale);
    }
  });
  await card.getByTestId("decision-open").focus();
  await page.keyboard.press("Enter");
  const chat = page.getByTestId("decision-chat-panel");
  await expect(chat).toBeVisible();
  await expect(page).toHaveURL(staffDecisionsUrl("?tab=reply"));
  // copy-free: the chat title includes the seeded name.
  await expect(page.getByTestId("decision-chat-title")).toHaveText("Chat with Chat Candidate");
  await expect(chat.getByTestId("slide-over-expand")).toHaveAttribute(
    "href",
    `/messages/${threadId}`,
  );
  await expect(page.getByTestId("decision-chat-body")).toHaveAttribute("aria-busy", "false");
  const bubbles = page.getByTestId("decision-chat-messages").locator("li");
  await expect(bubbles).toHaveCount(3);
  await expect(page.getByTestId("decision-chat-messages")).not.toContainText(bodies[0] ?? "");
  await expect(page.getByTestId("decision-chat-messages")).toContainText(bodies[3] ?? "");
  await expect(chat.getByTestId("decision-reply-body")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(chat).toHaveCount(0);
  await expect(card.getByTestId("decision-open")).toBeFocused();

  // (b) Stacked over the decision panel: Esc once closes the chat only. The
  // panel's entrance keeps the reply tab named (closing the panel drops only
  // `?panel=`, and the card must still be under the walk for step (c)).
  await page.goto(`/org/decisions?tab=reply&panel=reply:${threadId}`);
  const decisionPanel = page.getByTestId("list-detail-panel");
  await expect(decisionPanel).toBeVisible();
  await expect(page.getByTestId("panel-body")).toHaveAttribute("aria-busy", "false");
  await decisionPanel.getByTestId("decision-open").click();
  await expect(page.getByTestId("decision-chat-panel")).toBeVisible();
  // Radix changes which layer owns Escape in a later task.
  await awaitUpperLayerOwnsEscape(page, page.getByTestId("decision-chat-panel"));
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("decision-chat-panel")).toHaveCount(0);
  await expect(decisionPanel).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(decisionPanel).toHaveCount(0);

  // (c) Sending from the chat: the SAME /org/decisions reply — the chat closes,
  // the card retires on revalidation, the thread page shows the message last.
  const reply = `How about next Tuesday afternoon? ${suffix}`;
  await card.getByTestId("decision-open").click();
  await expect(page.getByTestId("decision-chat-body")).toHaveAttribute("aria-busy", "false");
  await page.getByTestId("decision-chat-panel").getByTestId("decision-reply-body").fill(reply);
  await page.getByTestId("decision-chat-panel").getByTestId("decision-reply-send").click();
  await expect(page.getByTestId("toast").filter({ hasText: "Reply sent" })).toBeVisible();
  await expect(page.getByTestId("decision-chat-panel")).toHaveCount(0);
  await expect(page.getByTestId(`decision-card-reply-${threadId}`)).toHaveCount(0);
  // The card that held focus has left the list: the tab panel takes focus so
  // the place is read ("Reply, tab panel") and the next step enters what is
  // left.
  await expect(page.getByTestId("decisions-tab-panel")).toBeFocused();
  await page.goto(`/messages/${threadId}`);
  await expect(page.getByTestId("thread-messages").locator("li").last()).toContainText(reply);
});

/** One chat on `jobId` in which the candidate spoke last: a reply card addressed to `deciderId`. */
async function seedReplyThread(jobId: string, deciderId: string, n: number): Promise<string> {
  const candidate = await seedPerson(
    `Reply Candidate${n}`,
    `inline-reply-${randomUUID().slice(0, 8)}@example.com`,
  );
  return await withDb(async (client) => {
    await client.query(
      `INSERT INTO job_staff_assignments (organization_id, job_id, person_id, role)
       VALUES ($1, $2, $3, 'owner') ON CONFLICT DO NOTHING`,
      [organizationId, jobId, deciderId],
    );
    const thread = await client.query<{ id: string }>(
      `INSERT INTO threads (organization_id, subject_kind, subject_ref) VALUES ($1, 'job', $2) RETURNING id`,
      [organizationId, jobId],
    );
    const id = thread.rows[0]?.id;
    if (id === undefined) throw new Error("thread seed failed");
    await client.query(
      `INSERT INTO thread_topics (organization_id, thread_id, kind, ref, opened_at)
       SELECT organization_id, id, 'job', subject_ref, created_at FROM threads WHERE id = $1`,
      [id],
    );
    await client.query(
      `INSERT INTO thread_participants (organization_id, thread_id, person_id, role)
       VALUES ($1, $2, $3, 'candidate'), ($1, $2, $4, 'employer')`,
      [organizationId, id, candidate.id, deciderId],
    );
    await seedApplicationGrant(client, organizationId, candidate.id);
    await client.query(
      `INSERT INTO messages (organization_id, thread_id, sender_person_id, origin, body, created_at)
       VALUES ($1, $2, $3, 'human', 'When are you available next week?', now() - make_interval(secs => $4))`,
      [organizationId, id, candidate.id, 10 + n],
    );
    return id;
  });
}

test("Keyboard replies return focus to the containing section in Decisions, Home and the job room", async ({
  page,
}) => {
  test.setTimeout(180_000);
  const { personId } = await signInDecider(page);
  const jobId = await seedJob(`Decide Inline Reply ${suffix}`);
  const threadIds: string[] = [];
  for (let n = 0; n < 3; n += 1) threadIds.push(await seedReplyThread(jobId, personId, n));

  /**
   * Reply on `card` from its own field, with the send button holding focus.
   * The card hides at the press, before the answer: `saved` is
   * the saved reply, awaited before the walk leaves the page — or the next
   * page would still draw the card.
   */
  const replyOn = async (card: Locator, text: string): Promise<{ saved: Promise<unknown> }> => {
    await card.getByTestId("decision-reply-body").fill(text);
    await card.getByTestId("decision-reply-send").focus();
    const saved = page.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        new URL(response.url()).pathname.startsWith("/org/decisions"),
    );
    await page.keyboard.press("Enter");
    await expect(card).toHaveCount(0);
    return { saved };
  };
  const nextTabStaysIn = async (frame: Locator): Promise<void> => {
    await page.keyboard.press("Tab");
    await expect
      .poll(() =>
        frame.evaluate(
          (box) => box !== document.activeElement && box.contains(document.activeElement),
        ),
      )
      .toBe(true);
  };

  // Decisions: the tab panel, one beat after the press (D-244's seat).
  await page.goto("/org/decisions?tab=reply");
  await expectHydrated(page);
  const savedInQueue = await replyOn(
    page.getByTestId(`decision-card-reply-${threadIds[0]}`),
    `List reply ${suffix}`,
  );
  const tabPanel = page.getByTestId("decisions-tab-panel");
  await expect(tabPanel).toBeFocused();
  await nextTabStaysIn(tabPanel);
  await savedInQueue.saved;

  // Home: the kind's section. The organization is shared across this file's
  // walks, so the card answered is whichever stands first.
  await page.goto("/org");
  await expectHydrated(page);
  const homeSection = page.getByTestId("home-kind-reply");
  const homeCards = homeSection.locator('[data-testid^="decision-card-reply-"]');
  await expect(homeCards.nth(1)).toBeVisible();
  const answeredAtHome = await homeCards.nth(0).getAttribute("data-testid");
  const savedAtHome = await replyOn(page.getByTestId(answeredAtHome ?? ""), `Home reply ${suffix}`);
  await expect(homeSection).toBeFocused();
  await nextTabStaysIn(homeSection);
  await savedAtHome.saved;

  // The job room: its decisions section, named by its heading.
  await page.goto(`/jobs/${jobId}`);
  await expectHydrated(page);
  const roomSection = page.getByTestId("room-decisions");
  const roomCards = roomSection.locator('[data-testid^="decision-card-reply-"]');
  await expect(roomCards.first()).toBeVisible();
  const answeredInRoom = await roomCards.nth(0).getAttribute("data-testid");
  const savedInRoom = await replyOn(page.getByTestId(answeredInRoom ?? ""), `Room reply ${suffix}`);
  await expect(roomSection).toBeFocused();
  await expect(roomSection).toHaveAccessibleName(/.+/);
  await savedInRoom.saved;
});

test("Required screening aspects send staff to details and block decisions until answered, then show the record", async ({
  page,
}) => {
  test.setTimeout(300_000);
  const { personId } = await signInDecider(page);
  const jobId = await seedJob(`Decide Doc Aspects ${suffix}`);
  const candidate = await seedPerson("Aspect Candidate", `decide-doc-${suffix}@example.com`);
  const docCandidacyId = await withDb(async (client) => {
    const requisition = await client.query<{ id: string }>(
      `INSERT INTO requisitions (organization_id, job_id) VALUES ($1, $2)
         ON CONFLICT (organization_id, job_id) DO UPDATE SET updated_at = now() RETURNING id`,
      [organizationId, jobId],
    );
    await client.query(
      `INSERT INTO job_evaluation_forms (job_id, organization_id, aspects)
       VALUES ($1, $2, $3::jsonb)`,
      [
        jobId,
        organizationId,
        JSON.stringify({
          doc: [
            {
              type: "choice",
              label: "Screening impression",
              required: true,
              options: ["Strong interest", "Pass"],
            },
            { type: "text", label: "Screening notes", required: false },
          ],
          interview: [],
        }),
      ],
    );
    const candidacy = await client.query<{ id: string }>(
      `INSERT INTO candidacies
         (organization_id, requisition_id, person_id, state, applied_at, state_changed_at)
       VALUES ($1, $2, $3, 'applied', now(), now()) RETURNING id`,
      [organizationId, requisition.rows[0]?.id, candidate.id],
    );
    await seedApplicationGrant(client, organizationId, candidate.id);
    await client.query(
      `INSERT INTO job_staff_assignments (organization_id, job_id, person_id, role)
       VALUES ($1, $2, $3, 'owner') ON CONFLICT DO NOTHING`,
      [organizationId, jobId, personId],
    );
    return candidacy.rows[0]?.id as string;
  });

  // Home and Decisions share a card that links to details instead of offering inline actions.
  await page.goto("/org");
  const homeCard = page.getByTestId(`decision-card-advance-${docCandidacyId}`);
  await expect(homeCard.getByTestId("decision-advance-doc-note")).toBeVisible();
  await expect(homeCard.getByTestId("decision-advance-pass")).toHaveCount(0);
  // Select Advance explicitly because the shared organization may also have a Schedule card.
  await page.goto("/org/decisions?tab=advance");
  const card = page.getByTestId(`decision-card-advance-${docCandidacyId}`);
  await expect(card.getByTestId("decision-advance-doc-note")).toBeVisible();
  await expect(card.getByTestId("decision-advance-pass")).toHaveCount(0);
  await expect(card.getByTestId("decision-advance-decline")).toHaveCount(0);
  await card.getByTestId("decision-advance-open-detail").click();
  await expect(page).toHaveURL(staffDecisionsUrl(`/advance/${docCandidacyId}`));

  // An unanswered required aspect blocks the decision with an inline error.
  await expect(page.getByTestId("doc-judgment-card")).toBeVisible();
  await expect(page.getByTestId("doc-decision-evidence")).toBeVisible();
  await page.getByTestId("decision-advance-pass").click();
  await expect(page.getByTestId("evaluation-aspect-error-0-doc-decide")).toBeVisible();
  await expect(page).toHaveURL(staffDecisionsUrl(`/advance/${docCandidacyId}`));

  // Answer it and save the decision with its record.
  await page.getByTestId("evaluation-aspect-0-opt-0-doc-decide").click();
  await page.getByTestId("doc-judgment-deciding-note").fill("Combines implementation and outreach");
  await page.getByTestId("doc-judgment-handoff-note").fill("Ask about design tradeoffs");
  await page.getByTestId("decision-advance-pass").click();
  await expect(page).toHaveURL(staffDecisionsUrl());

  // The completed decision shows the record and privacy note.
  await page.goto(`/org/decisions/advance/${docCandidacyId}`);
  await expect(page.getByTestId("decision-fold")).toBeVisible();
  const record = page.getByTestId("doc-decision-record");
  await expect(record).toContainText("Screening impression"); // copy-free: seeded aspect label.
  await expect(record).toContainText("Strong interest"); // copy-free: seeded answer.
  await expect(record).toContainText("Combines implementation and outreach"); // copy-free: note entered above.
  await expect(record).toContainText("Ask about design tradeoffs"); // copy-free: handoff entered above.
  await expect(record).toContainText(
    "Records are visible to your team only. They never reach the candidate.",
  );
});

test("Review collected evaluations, write one and record a pass without advancing the stage", async ({
  page,
}) => {
  test.setTimeout(300_000);
  const { personId } = await signInDecider(page);
  const jobId = await seedJob(`Decide Interview ${suffix}`);
  const candidate = await seedPerson(
    "Interview Candidate",
    `decide-interview-${suffix}@example.com`,
  );
  const colleague = await seedPerson(
    "Submitted Colleague",
    `decide-colleague-a-${suffix}@example.com`,
  );
  const pendingMate = await seedPerson(
    "Pending Colleague",
    `decide-colleague-b-${suffix}@example.com`,
  );
  const { candidacyId, slotId, ownRequestId } = await withDb(async (client) => {
    for (const member of [colleague.id, pendingMate.id]) {
      await client.query(
        `INSERT INTO org_memberships (organization_id, person_id, role, onboarded_at)
         VALUES ($1, $2, 'member', now()) ON CONFLICT DO NOTHING`,
        [organizationId, member],
      );
    }
    await client.query(
      `INSERT INTO job_staff_assignments (organization_id, job_id, person_id, role)
       VALUES ($1, $2, $3, 'owner') ON CONFLICT DO NOTHING`,
      [organizationId, jobId, personId],
    );
    // The interview definition determines question order.
    await client.query(
      `INSERT INTO job_evaluation_forms (job_id, organization_id, aspects)
       VALUES ($1, $2, $3::jsonb)`,
      [
        jobId,
        organizationId,
        JSON.stringify({
          doc: [],
          interview: [
            {
              type: "choice",
              label: "Design rationale",
              required: false,
              options: ["Clear", "Needs guidance"],
            },
          ],
        }),
      ],
    );
    const requisition = await client.query<{ id: string }>(
      `INSERT INTO requisitions (organization_id, job_id) VALUES ($1, $2)
         ON CONFLICT (organization_id, job_id) DO UPDATE SET updated_at = now() RETURNING id`,
      [organizationId, jobId],
    );
    const candidacy = await client.query<{ id: string }>(
      `INSERT INTO candidacies
         (organization_id, requisition_id, person_id, state, applied_at, state_changed_at)
       VALUES ($1, $2, $3, 'interviewing', now() - interval '10 days', now() - interval '3 days')
       RETURNING id`,
      [organizationId, requisition.rows[0]?.id, candidate.id],
    );
    await seedApplicationGrant(client, organizationId, candidate.id);
    const cid = candidacy.rows[0]?.id as string;
    const slot = await client.query<{ id: string }>(
      `INSERT INTO interview_slots
         (organization_id, candidacy_id, starts_at, status, candidate_response, responded_at)
       VALUES ($1, $2, now() - interval '1 day', 'confirmed', 'accepted', now() - interval '2 days')
       RETURNING id`,
      [organizationId, cid],
    );
    const sid = slot.rows[0]?.id as string;
    // Three attendees: one submitted, one pending and the viewer about to evaluate.
    const filed: Record<string, string> = {};
    for (const evaluator of [colleague.id, pendingMate.id, personId]) {
      const request = await client.query<{ id: string }>(
        `INSERT INTO evaluation_requests
           (organization_id, job_id, requester_person_id, evaluator_person_id, origin, interview_slot_id, created_at)
         VALUES ($1, $2, NULL, $3, 'interview', $4, now() - interval '1 day') RETURNING id`,
        [organizationId, jobId, evaluator, sid],
      );
      filed[evaluator] = request.rows[0]?.id as string;
      await client.query(
        `INSERT INTO evaluation_request_items (organization_id, request_id, person_id)
         VALUES ($1, $2, $3)`,
        [organizationId, request.rows[0]?.id, candidate.id],
      );
    }
    await client.query(
      `UPDATE evaluation_request_items
          SET grade = 'A', aspect_answers = $3::jsonb, note = 'Explains designs clearly.', evaluated_at = now() - interval '12 hours'
        WHERE request_id = $1 AND person_id = $2`,
      [
        filed[colleague.id],
        candidate.id,
        JSON.stringify([{ aspect: "Design rationale", type: "choice", answer: "Clear" }]),
      ],
    );
    // The agent reminded the second colleague yesterday, 24 hours after the request.
    // Use relative times so the request is two days old and the reminder one day old.
    await client.query(
      `UPDATE evaluation_requests
          SET created_at = now() - interval '60 hours',
              last_reminded_at = now() - interval '36 hours',
              reminder_count = 1
        WHERE id = $1`,
      [filed[pendingMate.id]],
    );
    return { candidacyId: cid, slotId: sid, ownRequestId: filed[personId] as string };
  });

  // The card shows only the collection summary and the link to the evaluations.
  // Select the advance tab explicitly because the shared organization may have a schedule card.
  await page.goto("/org/decisions?tab=advance");
  const card = page.getByTestId(`decision-card-advance-${candidacyId}`);
  await expect(card.getByTestId("decision-evaluation-progress")).toContainText(
    "Interview evaluations: collected from 1 of 3", // copy-free: one of the three seeded attendees has submitted.
  );
  await expect(card.getByTestId("decision-advance-pass")).toHaveCount(0);
  await expect(card.getByTestId("decision-advance-offer")).toHaveCount(0);
  await expect(card.getByTestId("decision-advance-decline")).toHaveCount(0);
  await expect(card.getByTestId("candidate-intent-chip")).toHaveCount(0);
  await card.getByTestId("decision-advance-see-evaluations").click();
  await expect(page).toHaveURL(staffDecisionsUrl(`/advance/${candidacyId}`));

  // Compare the answers and check how long the outstanding request has been pending.
  await expect(page.getByTestId("interview-judgment-card")).toBeVisible();
  await expect(page.getByTestId("interview-decision-evidence")).toBeVisible();
  const aspectBlock = page.getByTestId("interview-aspect-block");
  await expect(aspectBlock).toContainText("Design rationale"); // copy-free: seeded question.
  await expect(aspectBlock).toContainText("Clear"); // copy-free: seeded answer.
  await expect(page.getByTestId("interview-collecting-line")).toHaveCount(1);
  await expect(page.getByTestId("interview-collecting-line")).toContainText("Pending Colleague"); // copy-free: seeded colleague.
  await expect(page.getByTestId("interview-collecting-line")).toContainText(
    // copy-free: elapsed days follow the seeded request and reminder times.
    "Evaluation requested from Pending Colleague 2 days ago and reminded yesterday.",
  );
  // The reminder is informational only. Require plain text with no children
  // so even a custom reminder control would fail the check.
  await expect(page.getByTestId("interview-collecting-line").locator("*")).toHaveCount(0);

  // Write an evaluation and return to see the viewer in place of the link.
  await page.getByTestId("interview-write-evaluation").click();
  await expect(page).toHaveURL(new RegExp(`/evaluation-requests/${ownRequestId}$`));
  await page.getByTestId(`evaluation-grade-b-${candidate.id}`).check();
  await page
    .getByTestId(`evaluation-note-${candidate.id}`)
    .fill("Interested under the right conditions.");
  await page.getByTestId(`evaluation-save-${candidate.id}`).click();
  await expect(page.getByTestId(`candidate-evaluated-${candidate.id}`)).toHaveText("Evaluated");
  await page.goto(`/org/decisions/advance/${candidacyId}`);
  await expect(page.getByTestId("interview-own-turn")).toHaveCount(0);
  await expect(page.getByTestId("interview-overall-block")).toContainText("You");

  // Record the deciding factor and pass without changing the stage.
  await expect(page.getByTestId("interview-pass-note")).toBeVisible();
  await page.getByTestId("interview-judgment-deciding-note").fill("Compared the evaluations"); // The record below must repeat this note.
  await page.getByTestId("decision-advance-pass").click();
  await expect(page).toHaveURL(staffDecisionsUrl());
  await expect(page.getByTestId(`decision-card-advance-${candidacyId}`)).toHaveCount(0);

  // The candidacy stays in interviewing with no new transition.
  // Only the slot verdict and interview decision record change.
  const after = await withDb(async (client) => ({
    state: (
      await client.query<{ state: string }>(`SELECT state FROM candidacies WHERE id = $1`, [
        candidacyId,
      ])
    ).rows[0]?.state,
    transitions: (
      await client.query<{ n: string }>(
        `SELECT count(*) AS n FROM candidacy_transitions WHERE candidacy_id = $1`,
        [candidacyId],
      )
    ).rows[0]?.n,
    verdict: (
      await client.query<{ employer_verdict: string | null }>(
        `SELECT employer_verdict FROM interview_slots WHERE id = $1`,
        [slotId],
      )
    ).rows[0]?.employer_verdict,
    records: (
      await client.query<{ stage: string; deciding_note: string | null }>(
        `SELECT stage, deciding_note FROM candidacy_decision_records WHERE candidacy_id = $1`,
        [candidacyId],
      )
    ).rows,
  }));
  expect(after.state).toBe("interviewing");
  expect(after.transitions).toBe("0"); // The seeded candidacy has no earlier transitions.
  expect(after.verdict).toBe("passed");
  expect(after.records).toEqual([
    { stage: "interview", deciding_note: "Compared the evaluations" }, // The note entered above.
  ]);

  // The record shows the interview stage and deciding factor.
  await page.goto(`/org/decisions/advance/${candidacyId}`);
  await expect(page.getByTestId("decision-fold")).toBeVisible();
  await expect(page.getByTestId("decision-record-stage")).toHaveText("After the interview");
  await expect(page.getByTestId("doc-decision-record")).toContainText("Compared the evaluations"); // copy-free: note entered above.
});

/**
 * `tag` keeps each caller's candidate email unique: two tests seeding the same
 * member in one project run would otherwise collide on `persons_email_unique`.
 */
async function seedAdvanceAndLog(email: string, tag = ""): Promise<void> {
  const member = await scenePersonByEmail(email);
  const memberOrganizationId = member.organizationId;
  const jobId = await seedScenePublishedJob({
    organizationId: memberOrganizationId,
    title: `Decide Tabs ${suffix}`,
    description: "E2E decisions tab posting.",
  });
  const candidate = await seedPerson(
    "Tab Candidate",
    `decide-tabs-candidate-${tag}${suffix}@example.com`,
  );
  await withDb(async (client) => {
    const requisition = await client.query<{ id: string }>(
      `INSERT INTO requisitions (organization_id, job_id) VALUES ($1, $2) RETURNING id`,
      [memberOrganizationId, jobId],
    );
    await client.query(
      `INSERT INTO candidacies
         (organization_id, requisition_id, person_id, state, applied_at, state_changed_at)
       VALUES ($1, $2, $3, 'applied', now(), now())`,
      [memberOrganizationId, requisition.rows[0]?.id, candidate.id],
    );
    await seedApplicationGrant(client, memberOrganizationId, candidate.id);
    await client.query(
      `INSERT INTO job_staff_assignments (organization_id, job_id, person_id, role)
       VALUES ($1, $2, $3, 'owner') ON CONFLICT DO NOTHING`,
      [memberOrganizationId, jobId, member.id],
    );
    // One decided record of the member's, so the log tab has a row to draw.
    await client.query(
      `INSERT INTO candidacy_transitions
         (organization_id, provenance, occurred_at, candidacy_id, subject_token, job_id,
          from_state, to_state, actor_token)
       VALUES ($1, 'provided', now() - interval '1 minute', gen_random_uuid(),
               gen_random_uuid(), $2, 'applied', 'screening_passed', $3)`,
      [memberOrganizationId, jobId, member.subjectToken],
    );
  });
}

const tabsMemberEmail = `decide-tabs-${suffix}@example.com`;

async function switchTabsThrice(page: Page): Promise<void> {
  await page.getByTestId("decisions-tab-log").click();
  await expect(page).toHaveURL(staffDecisionsUrl("?tab=log"));
  await expect(page.getByTestId("decisions-tab-log")).toHaveAttribute("aria-selected", "true");
  await expect(page.getByTestId("decisions-tab-panel")).toHaveAttribute("aria-busy", "false");
  await expect(page.getByTestId("decisions-log")).toBeVisible();
  await page.getByTestId("decisions-tab-advance").click();
  await expect(page).toHaveURL(staffDecisionsUrl("?tab=advance"));
  await expect(page.getByTestId("decisions-tab-advance")).toHaveAttribute("aria-selected", "true");
  await expect(page.getByTestId("decisions-tab-panel")).toHaveAttribute("aria-busy", "false");
  await expect(page.getByTestId("decisions-queue")).toBeVisible();
  await page.getByTestId("decisions-tab-log").click();
  await expect(page).toHaveURL(staffDecisionsUrl("?tab=log"));
  await expect(page.getByTestId("decisions-tab-log")).toHaveAttribute("aria-selected", "true");
  await expect(page.getByTestId("decisions-tab-panel")).toHaveAttribute("aria-busy", "false");
}

test("Arrows move focus and Enter chooses a tab from both Selection and History", async ({
  page,
}) => {
  await signInBoth(page, tabsMemberEmail, "Decide Tabs");
  await seedAdvanceAndLog(tabsMemberEmail, "manual-");
  await page.goto("/org/decisions?tab=advance");
  await expectHydrated(page);
  await expectManualTabActivation(page, {
    first: "advance",
    second: "log",
    urlFor: (tab) => staffDecisionsUrl(`?tab=${tab}`),
  });
  // Opened on the other tab, the arrow back behaves the same.
  await page.goto("/org/decisions?tab=log");
  await expectHydrated(page);
  await expectManualTabActivation(page, {
    first: "log",
    second: "advance",
    urlFor: (tab) => staffDecisionsUrl(`?tab=${tab}`),
    key: "ArrowLeft",
  });
});

test("Switching tabs under a 300ms delay keeps controls enabled, marks the panel busy and updates selection and URL without a scrim", async ({
  page,
}) => {
  test.setTimeout(180_000);
  await signInBoth(page, tabsMemberEmail, "Decide Tabs");
  await seedAdvanceAndLog(tabsMemberEmail);
  await page.goto("/org/decisions?tab=advance");
  await expect(page.getByTestId("decisions-tab-advance")).toHaveAttribute("aria-selected", "true");
  await expect(page.getByTestId("decisions-tab-log")).toBeVisible();
  await expectHydrated(page);
  await installTabMoveObservers(page);
  await delayTabReads(page);

  // The pressed tab's underline moves before the read returns (R3).
  await page.getByTestId("decisions-tab-log").click();
  await expect(page.getByTestId("decisions-tab-log")).toHaveAttribute("aria-selected", "true");
  await expect(page).toHaveURL(staffDecisionsUrl("?tab=log"));
  await expect(page.getByTestId("decisions-tab-panel")).toHaveAttribute("aria-busy", "false");
  await page.getByTestId("decisions-tab-advance").click();
  await expect(page).toHaveURL(staffDecisionsUrl("?tab=advance"));
  await expect(page.getByTestId("decisions-tab-panel")).toHaveAttribute("aria-busy", "false");
  await expect(page.getByTestId("decisions-queue")).toBeVisible();
  await page.getByTestId("decisions-tab-log").click();
  await expect(page).toHaveURL(staffDecisionsUrl("?tab=log"));
  await expect(page.getByTestId("decisions-tab-panel")).toHaveAttribute("aria-busy", "false");
  await expect(page.getByTestId("decisions-log")).toBeVisible();

  const delayed = await readTabMoveCounts(page);
  expect(delayed).toBeDefined();
  expect(delayed?.scrims).toBe(0);
  expect(delayed?.busy).toBeGreaterThanOrEqual(3);
  expect(delayed?.pending).toBeGreaterThanOrEqual(1);
  expect(delayed?.disabledWhileBusy).toBe(0);
  await expect(page.getByTestId("tab-pending")).toHaveCount(0);
  await expect(page.locator('[role="tab"][disabled]')).toHaveCount(0);

  // The control round (AC8): the same switches with no delay show neither
  // the scrim nor the pending face.
  await undelayTabReads(page);
  await resetTabMoveCounts(page);
  await switchTabsThrice(page);
  const undelayed = await readTabMoveCounts(page);
  expect(undelayed).toBeDefined();
  expect(undelayed?.scrims).toBe(0);
  expectNoPendingUnderBudget(undelayed);
  expect(undelayed?.disabledWhileBusy).toBe(0);
});

/** The log pager's number link, read from the one pager the log tab draws. */
function logPageLink(page: Page, label: string) {
  return page
    .getByRole("navigation", { name: "Pagination" })
    .getByRole("link", { name: label, exact: true });
}

test("Paging history under a 300ms delay keeps controls enabled and updates the busy panel, current page and URL without a scrim", async ({
  page,
}) => {
  test.setTimeout(180_000);
  // The unassigned member of the empty-queue test above, which also seeded the
  // rows: the organization's log already crosses the ten-row page boundary, and
  // the member's only tab is the log, so the pager is the one lens this member
  // moves.
  await signInBoth(page, `decide-empty-${suffix}@example.com`, "Decide Empty");
  await page.goto("/org/decisions?tab=log");
  await expect(logPageLink(page, "2")).toBeVisible();
  await expect(page.getByTestId("pagination-range")).toContainText("10");
  await expect(page.getByTestId("decisions-tab-panel")).toHaveAttribute("aria-busy", "false");
  await expectHydrated(page);
  await installTabMoveObservers(page);
  await delayTabReads(page);

  await logPageLink(page, "2").click();
  await expect(page).toHaveURL(staffDecisionsUrl("?tab=log&logPage=2"));
  await expect(logPageLink(page, "2")).toHaveAttribute("aria-current", "page");
  await expect(page.getByTestId("decisions-tab-panel")).toHaveAttribute("aria-busy", "false");
  await logPageLink(page, "1").click();
  await expect(page).toHaveURL(staffDecisionsUrl("?tab=log&logPage=1"));
  await expect(logPageLink(page, "1")).toHaveAttribute("aria-current", "page");
  await expect(page.getByTestId("decisions-tab-panel")).toHaveAttribute("aria-busy", "false");
  await logPageLink(page, "2").click();
  await expect(page).toHaveURL(staffDecisionsUrl("?tab=log&logPage=2"));
  await expect(logPageLink(page, "2")).toHaveAttribute("aria-current", "page");
  await expect(page.getByTestId("decisions-tab-panel")).toHaveAttribute("aria-busy", "false");
  // The tab's underline never moved: a page turn stays within the log tab.
  await expect(page.getByTestId("decisions-tab-log")).toHaveAttribute("aria-selected", "true");

  const delayed = await readTabMoveCounts(page);
  expect(delayed).toBeDefined();
  expect(delayed?.scrims).toBe(0);
  expect(delayed?.busy).toBeGreaterThanOrEqual(3);
  expect(delayed?.pending).toBeGreaterThanOrEqual(1);
  expect(delayed?.disabledWhileBusy).toBe(0);
  await expect(page.getByTestId("tab-pending")).toHaveCount(0);
  await expect(page.locator('[role="tab"][disabled]')).toHaveCount(0);

  // The control round: the same turns with no delay show neither the scrim
  // nor the pending face.
  await undelayTabReads(page);
  await resetTabMoveCounts(page);
  await logPageLink(page, "1").click();
  await expect(page).toHaveURL(staffDecisionsUrl("?tab=log&logPage=1"));
  await expect(page.getByTestId("decisions-tab-panel")).toHaveAttribute("aria-busy", "false");
  await logPageLink(page, "2").click();
  await expect(page).toHaveURL(staffDecisionsUrl("?tab=log&logPage=2"));
  await expect(page.getByTestId("decisions-tab-panel")).toHaveAttribute("aria-busy", "false");
  const undelayed = await readTabMoveCounts(page);
  expect(undelayed).toBeDefined();
  expect(undelayed?.scrims).toBe(0);
  expectNoPendingUnderBudget(undelayed);
  expect(undelayed?.disabledWhileBusy).toBe(0);
});

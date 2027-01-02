import { randomUUID } from "node:crypto";
import { futureSlotStart } from "@matchwire/db/testing/dates";
import { expect, type Page, test } from "@playwright/test";
import {
  scenePersonByEmail,
  seedApplicationWithSlot,
  seedScenePublishedJob,
} from "../helpers/candidate-seed";
import { seedApplicationGrant, withDb } from "../helpers/db";
import { holdPosts } from "../helpers/held-posts";
import { collectPageMetrics, pageOverflowPx } from "../helpers/reflow-geometry";
import { personByEmail, signIn, signInBoth, signOutViaShell } from "../helpers/session";
import { expectOptionRowsReachTouchFloor } from "../helpers/option-row-touch";
import { expectTypedValuesFold } from "../helpers/typed-value-fold";
import {
  delayTabReads,
  expectNoPendingUnderBudget,
  installTabMoveObservers,
  readTabMoveCounts,
  resetTabMoveCounts,
  undelayTabReads,
} from "../helpers/tab-moves";
import { CANDIDATE_PROFILE_VERSION } from "@matchwire/schema";

/** Page-scoped scrim counter — a true navigation would reset it to undefined. */
async function armScrimCounter(page: Page): Promise<void> {
  await page.evaluate(() => {
    (window as { __scrimCount?: number }).__scrimCount = 0;
    const observer = new MutationObserver((records) => {
      for (const record of records) {
        for (const node of record.addedNodes) {
          const hasScrim =
            node instanceof HTMLElement &&
            (node.matches('[data-testid="navigation-progress"]') ||
              node.querySelector('[data-testid="navigation-progress"]') !== null);
          if (hasScrim) {
            (window as { __scrimCount?: number }).__scrimCount =
              ((window as { __scrimCount?: number }).__scrimCount ?? 0) + 1;
          }
        }
      }
    });
    observer.observe(document.body, { childList: true, subtree: true });
  });
}

/** Seed a published job in the organization; publication UI is covered separately. */
async function seedPublishedJob(organizationId: string, title: string): Promise<string> {
  return await seedScenePublishedJob({
    organizationId,
    title,
    description: "E2E pipeline journey posting.",
  });
}

/**
 * UTC calendar day (YYYY-MM-DD) of a run-clock-derived instant, for the
 * date-input fills below. Dates that must be "in the future" derive from the
 * run's clock (ADR-0140); assertions reuse the SAME variable, never a second
 * literal. futureSlotStart's fixed 05:00Z keeps the JST form interpretation on
 * the same calendar day.
 */
function utcDayOf(date: Date): string {
  return date.toISOString().slice(0, 10);
}

/** `YYYY-MM-DD` of `instant` on the wall calendar of `timeZone` — what a date input's `min` compares against. */
function calendarDayIn(timeZone: string, instant: Date): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(instant);
}

/**
 * Open the candidate's candidacy on a job through the database seed. The
 * candidate's own move on a posting is interest (product canon §3); a
 * candidacy exists once the employer engages, so these specs seed it rather
 * than walking a UI door.
 */
async function seedCandidacy(candidateEmail: string, jobId: string): Promise<void> {
  await seedApplicationWithSlot({ candidate: await scenePersonByEmail(candidateEmail), jobId });
}

/** The active stages, eight rows each: 40 active rows keep the ended lens below any viewport. */
const TALL_PIPELINE_ACTIVE_STATES = [
  "applied",
  "screening_passed",
  "interviewing",
  "offered",
  "accepted",
] as const;
const TALL_PIPELINE_ROWS_PER_STAGE = 8;
/** Two pages of the lens (page size 20): the last page is short, so the document shrinks under it. */
const TALL_PIPELINE_ENDED_STATES = ["converted", "withdrawn", "declined"] as const;
const TALL_PIPELINE_ENDED_COUNT = 22;

/**
 * A job whose active pipeline is taller than any viewport and whose ended
 * lens holds two pages — the scene the ended lens's page turn is judged in.
 * Persons and candidacies go in directly, the VRT seed's shape:
 * the rows print a name and a state, nothing else of the person is read.
 */
async function seedTallPipeline(
  organizationId: string,
  jobId: string,
  suffix: string,
): Promise<void> {
  const states: string[] = [];
  for (const state of TALL_PIPELINE_ACTIVE_STATES) {
    for (let index = 0; index < TALL_PIPELINE_ROWS_PER_STAGE; index += 1) states.push(state);
  }
  for (let index = 0; index < TALL_PIPELINE_ENDED_COUNT; index += 1) {
    states.push(TALL_PIPELINE_ENDED_STATES[index % TALL_PIPELINE_ENDED_STATES.length] as string);
  }
  await withDb(async (client) => {
    const requisitionId = (
      await client.query<{ id: string }>(
        "INSERT INTO requisitions (organization_id, job_id) VALUES ($1, $2) RETURNING id",
        [organizationId, jobId],
      )
    ).rows[0]?.id;
    if (requisitionId === undefined) throw new Error("requisition seed failed");
    for (const [index, state] of states.entries()) {
      const name = `Candidate${String(index).padStart(2, "0")}`;
      const personId = (
        await client.query<{ id: string }>(
          "INSERT INTO persons (name, email, resume) VALUES ($1, $2, $3) RETURNING id",
          [
            name,
            `scroll-${suffix}-${index}@example.com`,
            JSON.stringify({ schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name } }),
          ],
        )
      ).rows[0]?.id;
      if (personId === undefined) throw new Error("person seed failed");
      // Distinct state_changed_at per row keeps the lens's order deterministic.
      await client.query(
        `INSERT INTO candidacies (organization_id, requisition_id, person_id, state, applied_at, state_changed_at)
         VALUES ($1, $2, $3, $4, now() - interval '30 days', now() - make_interval(hours => $5))`,
        [organizationId, requisitionId, personId, state, index],
      );
    }
  });
}

/**
 * After a page turn of the ended lens: the lens open with the expected range
 * line, its heading under the sticky header, and its first row inside the
 * viewport — the four things the turn promises at either width.
 */
async function expectEndedLensPlaced(page: Page, viewportHeight: number, range: string) {
  const lens = page.getByTestId("room-ended");
  await expect(lens).toHaveAttribute("data-state", "open");
  await expect(lens.getByTestId("pagination-range")).toHaveText(range);
  await expect(async () => {
    const header = await page.getByTestId("shell-header").boundingBox();
    const heading = await page.getByTestId("room-ended-toggle").boundingBox();
    const firstRow = await lens.locator('[data-testid^="room-ended-row-"]').first().boundingBox();
    if (header === null || heading === null || firstRow === null) throw new Error("no box");
    // Linux text metrics land the heading a sub-pixel above the header's edge
    // (98.06 against 99 in CI): within one pixel is the same row.
    expect(heading.y).toBeGreaterThanOrEqual(header.y + header.height - 1);
    expect(firstRow.y + firstRow.height).toBeLessThanOrEqual(viewportHeight);
  }).toPass({ timeout: 10_000 });
}

test("The employer follows the Pipeline tab through scheduling, acceptance and hire", async ({
  page,
}) => {
  test.setTimeout(240_000);
  const suffix = randomUUID().slice(0, 8);
  const jobTitle = `Pipeline Journey ${suffix}`;

  // --- Seed: a candidate holds an open candidacy ----------------------------
  const candidateEmail = `pipeline-candidate-${suffix}@example.com`;
  await signIn(page, candidateEmail, "Pipeline Candidate");
  const candidate = await personByEmail(candidateEmail);
  const jobId = await seedPublishedJob(candidate.organizationId, jobTitle);
  await seedCandidacy(candidateEmail, jobId);
  await page.goto(`/search/${jobId}`);
  await expect(page.getByTestId("my-candidacy-state")).toHaveText("Selection started");
  await signOutViaShell(page);
  await expect(page).toHaveURL(/\/signin$/);

  const employerEmail = `pipeline-employer-${suffix}@example.com`;
  await signInBoth(page, employerEmail, "Pipeline Employer");

  // Browser navigation stays on the tab and shows the pipeline section.
  await page.goto(`/jobs/${jobId}/pipeline`);
  await expect(page).toHaveURL(new RegExp(`/jobs/${jobId}/pipeline$`));
  await expect(page.getByTestId("job-tabs-head")).toBeVisible();
  await expect(page.getByTestId("room-pipeline")).toBeVisible();

  // --- The employer reaches the candidacy room from /jobs via the Pipeline tab's row.
  await page.goto("/jobs");
  await page.getByTestId(`job-link-${jobId}`).click();
  await expect(page).toHaveURL(new RegExp(`/jobs/${jobId}$`));
  // The overview keeps only the summary rail; the rows live on the Pipeline tab.
  await page.getByTestId("job-tab-pipeline").click();
  await expect(page).toHaveURL(new RegExp(`/jobs/${jobId}/pipeline$`));
  const appliedRow = page
    .getByTestId("room-stage-applied")
    .locator('[data-testid^="room-stage-row-"]')
    .first();
  // copy-free: seeded applicant name.
  await expect(appliedRow).toContainText("Pipeline Candidate");
  const candidacyId = (await appliedRow.getAttribute("data-testid"))?.replace(
    "room-stage-row-",
    "",
  );
  if (candidacyId === undefined) throw new Error("no candidacy row");
  await appliedRow.click();
  await expect(page).toHaveURL(new RegExp(`/jobs/${jobId}/pipeline/${candidacyId}$`));
  await expect(page.getByTestId("candidacy-state")).toHaveText("Selection started");

  await expect(page.getByTestId("shell-header")).toHaveAttribute("data-hydrated", "true");
  await armScrimCounter(page);
  const settledUrl = page.url();

  // Advance from applied through screening to interviewing in the candidacy
  // room. Every forward verb asks once in place before it moves (D-196): the
  // press arms the question and changes nothing, cancel (or Escape) closes it
  // and returns focus to the verb, and only the armed confirm moves the stage.
  const screeningMove = page.locator('form:has(input[name="to"][value="screening_passed"])');
  await page.getByTestId("transition-screening_passed").click();
  await expect(page.getByTestId("transition-question-screening_passed")).toContainText(
    // copy-free: the move question includes the seeded name and target stage.
    "This moves Pipeline Candidate to Screening passed.",
  );
  // The question carries the candidate's name and the job's: it folds inside the moves (D-316).
  await expectTypedValuesFold(page, ["stage-move-question"]);
  await expect(page.getByTestId("candidacy-state")).toHaveText("Selection started");
  await expect(screeningMove.locator("[data-confirm-cancel='true']")).toBeFocused();
  await screeningMove.locator("[data-confirm-cancel='true']").click();
  await expect(page.getByTestId("transition-question-screening_passed")).toHaveCount(0);
  await expect(page.getByTestId("transition-screening_passed")).toBeFocused();
  await expect(page.getByTestId("candidacy-state")).toHaveText("Selection started");
  await page.getByTestId("transition-screening_passed").click();
  await page.getByTestId("transition-confirm-screening_passed").click();
  await expect(
    // copy-free: the toast includes the target stage.
    page.getByTestId("toast").filter({ hasText: "Moved to Screening passed." }),
  ).toBeVisible();
  await expect(page.getByTestId("candidacy-state")).toHaveText("Screening passed");
  // The pressed move left with its answer: its focus is on the section it stood in.
  await expect(page.getByTestId("candidacy-moves")).toBeFocused();
  await page.getByTestId("transition-interviewing").click();
  await expect(page.getByTestId("transition-question-interviewing")).toBeVisible();
  await expect(page.getByTestId("candidacy-state")).toHaveText("Screening passed");
  // Focus reaches cancel one tick after the face mounts; an earlier Escape
  // would land outside the armed face and be ignored.
  const interviewingMove = page.locator('form:has(input[name="to"][value="interviewing"])');
  await expect(interviewingMove.locator("[data-confirm-cancel='true']")).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("transition-question-interviewing")).toHaveCount(0);
  await expect(page.getByTestId("transition-interviewing")).toBeFocused();
  await page.getByTestId("transition-interviewing").click();
  await page.getByTestId("transition-confirm-interviewing").click();
  // copy-free: the toast includes the target stage.
  await expect(
    page.getByTestId("toast").filter({ hasText: "Moved to Interviewing." }),
  ).toBeVisible();
  await expect(page.getByTestId("candidacy-state")).toHaveText("Interviewing");

  // Each transition appears in the room's body timeline, with the acting
  // staff member's name resolved on its entry.
  await expect(page.getByTestId("candidacy-timeline")).toContainText("Screening passed");
  await expect(page.getByTestId("candidacy-timeline")).toContainText("Interviewing");
  // copy-free: seeded employer name.
  await expect(page.getByTestId("candidacy-timeline")).toContainText("Pipeline Employer");

  // The room's crumb parent is the job room; register-hire is absent before accepted.
  await expect(page.getByTestId("back-to-room")).toHaveAttribute("href", `/jobs/${jobId}`);
  await expect(page.getByTestId("hire-open")).toHaveCount(0);

  // --- Scheduling: a start at or before now is refused at the date field ---
  // The date input's `min` is today in the form's own zone (the hidden
  // timeZone), so earlier days never leave the browser; today's 00:00 passes
  // `min` and is the action's refusal, bound to the date field — no Banner,
  // no slot. The zone is named once beside the timeline.
  const slotZone = await page.locator('#propose-slot input[name="timeZone"]').inputValue();
  const todayInZone = calendarDayIn(slotZone, new Date());
  await expect(page.getByTestId("slot-propose-date")).toHaveAttribute("min", todayInZone);
  await expect(page.getByTestId("time-zone-note")).toHaveCount(1);
  await expect(page.getByTestId("time-zone-note")).toContainText(slotZone);
  await page.getByTestId("slot-propose-date").fill(todayInZone);
  await page.getByTestId("slot-propose-start").fill("00:00");
  await page.getByTestId("slot-propose").click();
  await expect(page.getByTestId("slot-propose-date-error")).toHaveAttribute("role", "alert");
  await expect(page.getByTestId("slot-propose-date-error")).toContainText(
    "The start time is already in the past. Choose a date and time ahead.",
  );
  await expect(page.getByTestId("candidacy-error")).toHaveCount(0);
  await expect(page.locator('[data-testid^="slot-status-"]')).toHaveCount(0);

  // --- Scheduling: propose 2 slots, confirm 1, second confirm blocked -------
  // The proposal form uses separate date and time inputs.
  await page.getByTestId("slot-propose-date").fill(utcDayOf(futureSlotStart(1)));
  await page.getByTestId("slot-propose-start").fill("10:00");
  await page.getByTestId("slot-propose").click();
  await expect(page.locator('[data-testid^="slot-status-"]')).toHaveCount(1);
  // The refusal left the field once a later start went through.
  await expect(page.getByTestId("slot-propose-date-error")).toHaveCount(0);
  // A fresh proposal lands in the timeline with the explicit unresponded chip.
  await expect(page.locator('[data-testid^="slot-response-"]').first()).toHaveText("No response");
  await page.getByTestId("slot-propose-date").fill(utcDayOf(futureSlotStart(2)));
  await page.getByTestId("slot-propose-start").fill("14:00");
  await page.getByTestId("slot-propose").click();
  await expect(page.locator('[data-testid^="slot-status-"]')).toHaveCount(2);

  const confirmButtons = page.locator('[data-testid^="slot-confirm-"]');
  await confirmButtons.first().click();
  // Wait for the first confirm's completion toast BEFORE the second press:
  // while the POST is in flight the rail IGNORES further submissions, so an
  // immediate second click would never reach the server's typed conflict.
  await expect(page.getByTestId("toast").filter({ hasText: "Interview confirmed." })).toBeVisible();
  await expect(
    page.locator('[data-testid^="slot-status-"]').filter({ hasText: "Confirmed" }),
  ).toHaveCount(1);
  // The second confirm is refused with the typed conflict, changing nothing.
  await confirmButtons.first().click();
  await expect(page.getByTestId("candidacy-error")).toContainText(
    "Try another time. If this selection already has a confirmed interview, record its result after it ends or cancel it before it starts.",
  );
  await expect(
    page.locator('[data-testid^="slot-status-"]').filter({ hasText: "Confirmed" }),
  ).toHaveCount(1);

  await page.getByTestId("transition-offered").click();
  const offerQuestion = page.getByTestId("transition-question-offered");
  // copy-free: seeded applicant name.
  await expect(offerQuestion).toContainText("Pipeline Candidate");
  await expect(offerQuestion).toContainText(jobTitle);
  await expect(page.getByTestId("candidacy-state")).toHaveText("Interviewing");
  const heldPost = await holdPosts(page, "**/pipeline/*.data*");
  await page.getByTestId("transition-confirm-offered").click();
  await expect(page.getByTestId("transition-offered")).toHaveAttribute("aria-busy", "true");
  await expect(page.getByTestId("transition-offered")).toBeDisabled();
  await expect(offerQuestion).toHaveCount(0);
  await expect(page.getByTestId("decline-open")).toBeDisabled();
  await expect(page.getByTestId("decline-open")).not.toHaveAttribute("aria-busy", "true");
  // copy-free: the toast includes the target stage.
  await expect(page.getByTestId("toast").filter({ hasText: "Moved to Offered." })).toHaveCount(0);
  // The interception lands a beat after the face: poll for the one POST.
  await expect.poll(() => heldPost.count()).toBe(1);
  await heldPost.release();
  // copy-free: the toast includes the target stage.
  await expect(page.getByTestId("toast").filter({ hasText: "Moved to Offered." })).toBeVisible();
  await expect(page.getByTestId("candidacy-state")).toHaveText("Offered");
  const moveButtons = page.locator('button[data-testid^="transition-"]');
  await expect(moveButtons.first()).toBeEnabled();
  for (const button of await moveButtons.all()) await expect(button).toBeEnabled();
  await expect(page.getByTestId("candidacy-moves").locator("[aria-busy='true']")).toHaveCount(0);
  await expect(page.getByTestId("decline-open")).toBeEnabled();
  expect(heldPost.count()).toBe(1);

  // The whole walk so far stayed on the fetcher rail: no scrim ever mounted
  // and the URL never moved.
  expect(page.url()).toBe(settledUrl);
  expect(await page.evaluate(() => (window as { __scrimCount?: number }).__scrimCount)).toBe(0);

  // Moving to acceptance asks the same way (person + job) and holds the stage until confirmed.
  await page.getByTestId("transition-accepted").click();
  const acceptQuestion = page.getByTestId("transition-question-accepted");
  // copy-free: seeded applicant name.
  await expect(acceptQuestion).toContainText("Pipeline Candidate");
  await expect(acceptQuestion).toContainText(jobTitle);
  await expect(page.getByTestId("candidacy-state")).toHaveText("Offered");
  await page.getByTestId("transition-confirm-accepted").click();
  await expect(page.getByTestId("candidacy-state")).toHaveText("Accepted");

  // The Pipeline tab regroups the row under accepted and records the agreed capture outcome.
  await page.goto(`/jobs/${jobId}/pipeline`);
  await expect(
    page.getByTestId("room-stage-accepted").getByTestId(`room-stage-row-${candidacyId}`),
  ).toBeVisible();
  const { subjectToken: personToken } = await scenePersonByEmail(candidateEmail);
  const outcomes = await withDb(
    async (client) =>
      (
        await client.query<{ kind: string }>(
          "SELECT kind FROM match_outcomes WHERE job_id = $1 AND person_token = $2 AND kind = 'agreed'",
          [jobId, personToken],
        )
      ).rows,
  );
  expect(outcomes).toEqual([{ kind: "agreed" }]);

  // Conversion requires a start date and explicit two-step confirmation.
  const hireStartDate = utcDayOf(futureSlotStart(1));
  await page.getByTestId(`room-stage-row-${candidacyId}`).click();
  await expect(page).toHaveURL(new RegExp(`/jobs/${jobId}/pipeline/${candidacyId}$`));
  await expect(page.getByTestId("candidacy-state")).toHaveText("Accepted");
  await page.getByTestId("hire-start-date").fill(hireStartDate);
  await page.getByTestId("hire-open").click();
  await page.getByTestId("hire-confirm").click();
  await expect(page.getByTestId("toast").filter({ hasText: "Hire recorded." })).toBeVisible();

  // Converted is terminal: no transition or duplicate conversion controls remain,
  // while start date and seat guidance stay visible.
  await expect(page.getByTestId("candidacy-state")).toHaveText("Hired");
  await expect(page.locator('button[data-testid^="transition-"]')).toHaveCount(0);
  await expect(page.getByTestId("hire-open")).toHaveCount(0);
  await expect(page.getByTestId("candidacy-employment-start")).toHaveText(hireStartDate);
  await expect(page.getByTestId("hire-seat-hint")).toBeVisible();
  await expect(page.getByTestId("candidacy-timeline")).toContainText("Hired");

  // The hired outcome and the employment record landed in one commit.
  const hired = await withDb(
    async (client) =>
      (
        await client.query<{ kind: string }>(
          "SELECT kind FROM match_outcomes WHERE job_id = $1 AND person_token = $2 AND kind = 'hired'",
          [jobId, personToken],
        )
      ).rows,
  );
  expect(hired).toEqual([{ kind: "hired" }]);
  const employmentRows = await withDb(
    async (client) =>
      (
        await client.query<{ state: string; source: string; start_date: string }>(
          "SELECT state, source, start_date::text AS start_date FROM employments WHERE person_id = $1",
          [candidate.id],
        )
      ).rows,
  );
  expect(employmentRows).toEqual([
    { state: "active", source: "converted", start_date: hireStartDate },
  ]);

  // The room fits a 375px phone with no horizontal scroll, in both themes.
  await page.setViewportSize({ width: 375, height: 812 });
  for (const colorScheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme });
    await expect(page.getByTestId("candidacy-timeline")).toBeVisible();
    const overflow = pageOverflowPx(await page.evaluate(collectPageMetrics));
    expect(overflow, `${colorScheme} @375px`).toBeLessThanOrEqual(0);
  }
  // A later selection at the same company has reached the Decisions reminder.
  const next = await seedPublishedJob(candidate.organizationId, "Return");
  const owner = await personByEmail(employerEmail);
  await withDb((client) =>
    client.query(
      "INSERT INTO job_staff_assignments (organization_id, job_id, person_id, role) VALUES ($1, $2, $3, 'owner')",
      [candidate.organizationId, next, owner.id],
    ),
  );
  const { candidacyId: target } = await seedApplicationWithSlot({
    candidate: await scenePersonByEmail(candidateEmail),
    jobId: next,
    appliedDaysAgo: 20,
  });
  await withDb((client) =>
    client.query(
      "UPDATE candidacies SET state='accepted',state_changed_at=now()-interval '15 days' WHERE id=$1",
      [target],
    ),
  );
  await page.goto("/org/decisions");
  await expect(page.getByTestId("shell-header")).toHaveAttribute("data-hydrated", "true");
  const href = `/jobs/${next}/pipeline/${target}#hire`;
  await page.locator(`a[href="${href}"]`).click();
  await expect(page).toHaveURL(href);
  await expect(page.getByTestId("shell-header")).toHaveAttribute("data-hydrated", "true");
  const open = page.getByTestId("hire-open");
  const confirm = page.getByTestId("hire-confirm");
  const reason = page.getByRole("combobox", { name: /Employment that began/ });
  const start = utcDayOf(futureSlotStart(3));
  await page.getByTestId("hire-start-date").fill(start);
  await open.press("Enter");
  await expect(reason).toBeFocused();
  await reason.selectOption("resignation");
  await page.getByLabel("Departure date").fill(hireStartDate);
  await open.click();
  await expect(page.getByTestId("hire-section")).toContainText(
    `on ${hireStartDate} and start the new one on ${start}`,
  );
  // As above: Escape counts only once focus has reached cancel.
  await expect(
    page.getByTestId("hire-section").locator("[data-confirm-cancel='true']"),
  ).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(open).toBeFocused();
  await open.click();
  await reason.selectOption("internal_move");
  await expect(confirm).toHaveCount(0);
  await open.click();
  expect(pageOverflowPx(await page.evaluate(collectPageMetrics))).toBeLessThanOrEqual(0);
  // Invalidate the observed ID while the question is open.
  await withDb((client) =>
    client.query("UPDATE employments SET id=gen_random_uuid() WHERE person_id=$1", [candidate.id]),
  );
  await confirm.click();
  await expect(page.getByTestId("candidacy-error")).toContainText("could not end");
  await page.reload();
  await expect(page.getByTestId("shell-header")).toHaveAttribute("data-hydrated", "true");
  await page.getByTestId("hire-start-date").fill(start);
  await reason.selectOption("internal_move");
  await open.click();
  await confirm.click();
  await expect(page.getByTestId("candidacy-employment-start")).toHaveText(start);
  const rows = await withDb((client) =>
    client.query(
      "SELECT state,start_date::text,end_date::text,end_reason FROM employments WHERE person_id=$1 ORDER BY start_date",
      [candidate.id],
    ),
  );
  expect(rows.rows).toEqual([
    { state: "ended", start_date: hireStartDate, end_date: start, end_reason: "internal_move" },
    { state: "active", start_date: start, end_date: null, end_reason: null },
  ]);
});

test("Passing in two steps ends the candidacy and the ended list links back to it", async ({
  page,
}) => {
  test.setTimeout(180_000);
  const suffix = randomUUID().slice(0, 8);
  const candidateEmail = `decline-candidate-${suffix}@example.com`;
  await signIn(page, candidateEmail, "Decline Candidate");
  const candidate = await personByEmail(candidateEmail);
  const jobId = await seedPublishedJob(candidate.organizationId, `Decline Journey ${suffix}`);
  await seedCandidacy(candidateEmail, jobId);
  await signOutViaShell(page);
  await expect(page).toHaveURL(/\/signin$/);

  await signInBoth(page, `decline-employer-${suffix}@example.com`, "Decline Employer");
  await page.goto(`/jobs/${jobId}/pipeline`);
  const appliedRow = page
    .getByTestId("room-stage-applied")
    .locator('[data-testid^="room-stage-row-"]')
    .first();
  const candidacyId = (await appliedRow.getAttribute("data-testid"))?.replace(
    "room-stage-row-",
    "",
  );
  if (candidacyId === undefined) throw new Error("no candidacy row");
  await appliedRow.click();
  await expect(page).toHaveURL(new RegExp(`/jobs/${jobId}/pipeline/${candidacyId}$`));

  await page.getByTestId("decline-open").click();
  // Opened, cancel takes the focus one tick after the paint (D-245).
  await expect(page.locator("[data-confirm-popover] [data-confirm-popover-cancel]")).toBeFocused();
  await page.locator("[data-confirm-popover] [data-confirm-popover-cancel]").click();
  await expect(page.getByTestId("decline-confirm")).toHaveCount(0);
  await page.getByTestId("decline-open").click();
  await expect(page.locator("[data-confirm-popover]")).toMatchAriaSnapshot(`
    - dialog "Pass"
  `);
  await expect(page.getByTestId("decline-confirm")).toBeDisabled();
  // The three reasons reach the touch floor, read on this open face (D-344).
  await expectOptionRowsReachTouchFloor(page, ["decline-reason-options"]);
  await page.getByTestId("decision-decline-kind-requirements_unmet").check();
  await page.getByTestId("decline-confirm").click();

  // Declined is terminal and exposes no further employer actions.
  await expect(page.getByTestId("candidacy-state")).toHaveText("Passed");
  await expect(page.locator('button[data-testid^="transition-"]')).toHaveCount(0);
  await expect(page.getByTestId("decline-open")).toHaveCount(0);

  await page.goto(`/jobs/${jobId}/pipeline`);
  const endedLens = page.getByTestId("room-ended");
  await expect(endedLens).toBeVisible();
  // copy-free: the heading includes the single ended case.
  await expect(endedLens).toContainText("Ended (1)");
  const endedRow = page.getByTestId(`room-ended-row-${candidacyId}`);
  await expect(endedRow).not.toBeVisible();
  const endedToggle = page.getByTestId("room-ended-toggle");
  await endedToggle.click();
  await expect(endedRow).toBeVisible();
  await expect(endedRow).toContainText("Passed");
  await endedToggle.click();
  await expect(endedRow).not.toBeVisible();
  await endedToggle.click();
  await endedRow.click();
  await expect(page).toHaveURL(new RegExp(`/jobs/${jobId}/pipeline/${candidacyId}$`));
});

test("Paging ended cases places the heading below the fixed header without jumping to the top", async ({
  page,
}) => {
  test.setTimeout(180_000);
  const suffix = randomUUID().slice(0, 8);
  const employerEmail = `scroll-employer-${suffix}@example.com`;
  await signInBoth(page, employerEmail, "Scroll Employer");
  const employer = await personByEmail(employerEmail);
  const jobId = await seedPublishedJob(employer.organizationId, `Scroll Journey ${suffix}`);
  await seedTallPipeline(employer.organizationId, jobId, suffix);

  const viewport = page.viewportSize();
  try {
    for (const size of [
      { width: 1280, height: 900 },
      { width: 390, height: 844 },
    ]) {
      await page.setViewportSize(size);
      await page.goto(`/jobs/${jobId}/pipeline`);
      // A pre-hydration press would navigate the document instead of the router.
      await expect(page.getByTestId("shell-header")).toHaveAttribute("data-hydrated", "true");
      const lens = page.getByTestId("room-ended");
      // copy-free: the heading includes the 22 seeded cases.
      await expect(lens).toContainText("Ended (22)");
      await page.getByTestId("room-ended-toggle").click();
      await expect(lens).toHaveAttribute("data-state", "open");
      // copy-free: the range uses the first 20 of 22 seeded cases.
      await expect(lens.getByTestId("pagination-range")).toHaveText("1–20 of 22");

      // The scene: the pager at the viewport's bottom edge, the page scrolled
      // far below the top — where the router's scroll reset would have put it.
      const nav = lens.getByRole("navigation");
      await nav.evaluate((element) => element.scrollIntoView({ block: "end" }));
      expect(await page.evaluate(() => window.scrollY)).toBeGreaterThan(0);
      await nav.getByRole("link", { name: "2", exact: true }).click();
      await expect(page).toHaveURL(new RegExp(`/jobs/${jobId}/pipeline\\?endedPage=2$`));
      await expectEndedLensPlaced(page, size.height, "21–22 of 22");

      // Back to page 1 — the parameter's absence — places the lens the same way.
      await lens.getByRole("navigation").getByRole("link", { name: "1", exact: true }).click();
      await expect(page).toHaveURL(new RegExp(`/jobs/${jobId}/pipeline$`));
      await expectEndedLensPlaced(page, size.height, "1–20 of 22");
    }
  } finally {
    if (viewport !== null) await page.setViewportSize(viewport);
  }
});

/** The ended lens's pager number link, read from the one pager the lens draws. */
function endedPageLink(page: Page, label: string) {
  return page
    .getByTestId("room-ended-lens")
    .getByRole("navigation")
    .getByRole("link", { name: label, exact: true });
}

test("Paging ended cases under a 300ms delay keeps the busy list visible and controls enabled without a scrim", async ({
  page,
}) => {
  test.setTimeout(180_000);
  const suffix = randomUUID().slice(0, 8);
  const employerEmail = `lens-employer-${suffix}@example.com`;
  await signInBoth(page, employerEmail, "Lens Employer");
  const employer = await personByEmail(employerEmail);
  const jobId = await seedPublishedJob(employer.organizationId, `Lens Journey ${suffix}`);
  await seedTallPipeline(employer.organizationId, jobId, suffix);

  const viewport = page.viewportSize();
  // A viewport shorter than the lens (range line, twenty one-line rows and
  // the pager, about 650px): with the pager at the bottom edge the lens's
  // head is ABOVE the header, so the seat has to stick to be seen at all.
  const size = { width: 1280, height: 600 };
  try {
    await page.setViewportSize(size);
    await page.goto(`/jobs/${jobId}/pipeline`);
    await expect(page.getByTestId("shell-header")).toHaveAttribute("data-hydrated", "true");
    const lens = page.getByTestId("room-ended");
    await page.getByTestId("room-ended-toggle").click();
    await expect(lens).toHaveAttribute("data-state", "open");
    await expect(page.getByTestId("room-ended-lens")).toHaveAttribute("aria-busy", "false");
    await expect(endedPageLink(page, "2")).toBeVisible();
    await installTabMoveObservers(page, {
      busyTestId: "room-ended-lens",
      triggerSelector: '[data-testid="room-ended-lens"] nav a',
    });
    await delayTabReads(page);

    // The scene of D-242: the pager at the viewport's bottom edge, the lens's
    // head far above the top. The pending face must appear on screen anyway.
    const nav = page.getByTestId("room-ended-lens").getByRole("navigation");
    await nav.evaluate((element) => element.scrollIntoView({ block: "end" }));
    expect(await page.evaluate(() => window.scrollY)).toBeGreaterThan(0);
    const headerBox = await page.getByTestId("shell-header").boundingBox();
    if (headerBox === null) throw new Error("no header box");
    const headerBottom = headerBox.y + headerBox.height;
    // The sticky branch is the one under judgement: the lens's head is above
    // the header's bottom edge, so a seat at its in-flow position would be
    // hidden and only a seat that follows the viewport can be seen.
    const lensBox = await page.getByTestId("room-ended-lens").boundingBox();
    if (lensBox === null) throw new Error("no lens box");
    expect(lensBox.y).toBeLessThan(headerBottom);
    await endedPageLink(page, "2").click();
    await expect(page).toHaveURL(new RegExp(`/jobs/${jobId}/pipeline\\?endedPage=2$`));
    await expect(page.getByTestId("room-ended-lens")).toHaveAttribute("aria-busy", "false");
    await endedPageLink(page, "1").click();
    await expect(page).toHaveURL(new RegExp(`/jobs/${jobId}/pipeline$`));
    await expect(page.getByTestId("room-ended-lens")).toHaveAttribute("aria-busy", "false");
    // The band and the active pipeline above the lens never waited.
    await expect(page.getByTestId("room-pipeline")).not.toHaveAttribute("aria-busy", "true");

    const delayed = await readTabMoveCounts(page);
    expect(delayed).toBeDefined();
    expect(delayed?.scrims).toBe(0);
    expect(delayed?.busy).toBeGreaterThanOrEqual(2);
    expect(delayed?.pending).toBeGreaterThanOrEqual(1);
    expect(delayed?.disabledWhileBusy).toBe(0);
    await expect(page.getByTestId("tab-pending")).toHaveCount(0);
    // The seat followed the viewport: the first face appeared exactly under
    // the shell's header (its measured bottom edge, 58px or 99px with the
    // staff sub-navigation row) and inside the viewport, though the lens's
    // head was scrolled above the header.
    const firstBox = delayed?.pendingBoxes[0];
    if (firstBox === undefined) throw new Error("no pending box");
    // The seat's top is the header's measured bottom edge; the driver's boxes
    // carry sub-pixel fractions on Linux, so within one pixel is a match.
    expect(Math.abs(firstBox.top - headerBottom)).toBeLessThanOrEqual(1);
    expect(firstBox.top).toBeLessThan(firstBox.viewportHeight);

    // The control round: the same turn with no delay shows neither the scrim
    // nor the pending face.
    await undelayTabReads(page);
    await resetTabMoveCounts(page);
    await endedPageLink(page, "2").click();
    await expect(page).toHaveURL(new RegExp(`/jobs/${jobId}/pipeline\\?endedPage=2$`));
    await expect(page.getByTestId("room-ended-lens")).toHaveAttribute("aria-busy", "false");
    const undelayed = await readTabMoveCounts(page);
    expect(undelayed).toBeDefined();
    expect(undelayed?.scrims).toBe(0);
    expectNoPendingUnderBudget(undelayed);
    expect(undelayed?.disabledWhileBusy).toBe(0);
  } finally {
    if (viewport !== null) await page.setViewportSize(viewport);
  }
});

test("Pause and reopen the requisition from Settings", async ({ page }) => {
  test.setTimeout(180_000);
  const suffix = randomUUID().slice(0, 8);
  const employerEmail = `pause-employer-${suffix}@example.com`;
  await signInBoth(page, employerEmail, "Pause Employer");
  const employer = await personByEmail(employerEmail);
  const jobId = await seedPublishedJob(employer.organizationId, `Pause Journey ${suffix}`);

  await page.goto(`/jobs/${jobId}/settings?panel=seat`);
  await expect(page.getByTestId("settings-seat-state")).toContainText("Open");
  await page.getByTestId("room-seat-to-on_hold").click();
  await expect(page.getByTestId("room-seat-question-on_hold")).toContainText(
    `Pause Journey ${suffix}`,
  );
  await expect(page.getByTestId("room-seat-question-on_hold")).toContainText(
    "This job is not recruiting right now",
  );
  // The question carries the job's title: it folds inside the seat card (D-316).
  await expectTypedValuesFold(page, ["seat-switch-question"]);
  await expect(page.getByTestId("settings-seat-state")).toContainText("Open");
  const heldSeat = await holdPosts(page, "**/settings.data*");
  await page.getByTestId("room-seat-confirm-on_hold").click();
  await expect(page.getByTestId("room-seat-to-on_hold")).toHaveAttribute("aria-busy", "true");
  await expect(page.getByTestId("room-seat-to-on_hold")).toBeDisabled();
  await expect(page.getByTestId("room-seat-question-on_hold")).toHaveCount(0);
  await expect(page.getByTestId("room-seat-to-filled")).toBeDisabled();
  await expect(page.getByTestId("room-seat-to-filled")).not.toHaveAttribute("aria-busy", "true");
  await expect.poll(() => heldSeat.count()).toBe(1);
  await heldSeat.release();
  // copy-free: the confirmation includes the new requisition state.
  await expect(page.getByTestId("toast")).toContainText("Set to On hold.");
  await expect(page.getByTestId("settings-seat-state")).toContainText("On hold");
  await expect(page.getByTestId("room-seat-to-open")).toBeEnabled();
  expect(heldSeat.count()).toBe(1);

  // Reopen restores the seat after a fresh landing — one press, no
  // confirmation (it only gives the acceptance back), with its own toast.
  await page.goto(`/jobs/${jobId}/settings?panel=seat`);
  await expect(page.getByTestId("settings-seat-state")).toContainText("On hold");
  await page.getByTestId("room-seat-to-open").click();
  // copy-free: the confirmation includes the new requisition state.
  await expect(page.getByTestId("toast")).toContainText("Set to Open.");
  await expect(page.getByTestId("settings-seat-state")).toContainText("Open");
});

/**
 * The pipeline detail shows the candidate's response on every slot, and
 * confirming an explicitly declined slot refuses with the Banner (the minimal
 * mutuality gate) until the response changes.
 */
test("candidate response chips render and a declined slot refuses confirmation until the response changes", async ({
  page,
}) => {
  test.setTimeout(180_000);
  const suffix = randomUUID().slice(0, 8);
  const jobTitle = `Mutuality Gate ${suffix}`;

  // Seed: a candidate holds an open candidacy.
  const candidateEmail = `mutuality-candidate-${suffix}@example.com`;
  await signIn(page, candidateEmail, "Mutuality Candidate");
  const candidate = await personByEmail(candidateEmail);
  const jobId = await seedPublishedJob(candidate.organizationId, jobTitle);
  await seedCandidacy(candidateEmail, jobId);
  await signOutViaShell(page);

  // The employer proposes a slot on the detail.
  await signInBoth(page, `mutuality-employer-${suffix}@example.com`, "Mutuality Employer");
  const candidacyId = await withDb(async (client) => {
    const result = await client.query<{ id: string }>(
      `SELECT id FROM candidacies WHERE person_id = $1`,
      [candidate.id],
    );
    const id = result.rows[0]?.id;
    if (id === undefined) throw new Error("no candidacy");
    return id;
  });
  await page.goto(`/jobs/${jobId}/pipeline/${candidacyId}`);
  await page.getByTestId("slot-propose-date").fill(utcDayOf(futureSlotStart(1)));
  await page.getByTestId("slot-propose-start").fill("10:00");
  await page.getByTestId("slot-propose").click();
  // A fresh proposal renders the explicit unresponded state.
  const responseChip = page.locator('[data-testid^="slot-response-"]').first();
  await expect(responseChip).toHaveText("No response");

  // Candidate UI is covered in applications.spec.ts, so seed the declined
  // response state directly here.
  await withDb(async (client) => {
    await client.query(
      `UPDATE interview_slots SET candidate_response = 'declined', responded_at = now()
        WHERE candidacy_id = $1`,
      [candidacyId],
    );
  });
  await page.reload();
  await expect(responseChip).toHaveText("Not available");

  // Confirmation of an explicitly declined slot shows a stable refusal and leaves it proposed.
  await page.locator('[data-testid^="slot-confirm-"]').first().click();
  await expect(page.getByTestId("candidacy-error")).toContainText(
    "The candidate declined this slot. Propose another slot or wait for a changed response.",
  );
  await expect(
    page.locator('[data-testid^="slot-status-"]').filter({ hasText: "Confirmed" }),
  ).toHaveCount(0);

  // A changed response (accepted) unblocks the confirm.
  await withDb(async (client) => {
    await client.query(
      `UPDATE interview_slots SET candidate_response = 'accepted', responded_at = now()
        WHERE candidacy_id = $1`,
      [candidacyId],
    );
  });
  await page.reload();
  await expect(responseChip).toHaveText("Accepted");
  await page.locator('[data-testid^="slot-confirm-"]').first().click();
  await expect(
    page.locator('[data-testid^="slot-status-"]').filter({ hasText: "Confirmed" }),
  ).toHaveCount(1);
});

async function seedRoomScene(input: {
  organizationId: string;
  staffPersonId: string;
  jobId: string;
  suffix: string;
  state: "applied" | "interviewing";
  /** A confirmed interview that already happened — the interview judgment's anchor. */
  doneInterview?: boolean;
  /** A required document aspect: the applied leg's advance is refused until it is answered. */
  requiredDocAspect?: boolean;
}): Promise<string> {
  return await withDb(async (client) => {
    const name = `Candidate ${input.suffix}`;
    const person = await client.query<{ id: string }>(
      "INSERT INTO persons (name, email, resume) VALUES ($1, $2, $3) RETURNING id",
      [
        name,
        `room-scene-${input.suffix}@example.com`,
        JSON.stringify({ schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name } }),
      ],
    );
    const candidateId = person.rows[0]?.id;
    if (candidateId === undefined) throw new Error("person seed failed");
    const requisition = await client.query<{ id: string }>(
      `INSERT INTO requisitions (organization_id, job_id) VALUES ($1, $2)
         ON CONFLICT (organization_id, job_id) DO UPDATE SET updated_at = now() RETURNING id`,
      [input.organizationId, input.jobId],
    );
    if (input.requiredDocAspect === true) {
      await client.query(
        `INSERT INTO job_evaluation_forms (job_id, organization_id, aspects)
         VALUES ($1, $2, $3::jsonb)`,
        [
          input.jobId,
          input.organizationId,
          JSON.stringify({
            doc: [
              {
                type: "choice",
                label: "Screening impression",
                required: true,
                options: ["Strong interest", "Passed"],
              },
            ],
            interview: [],
          }),
        ],
      );
    }
    const candidacy = await client.query<{ id: string }>(
      `INSERT INTO candidacies
         (organization_id, requisition_id, person_id, state, applied_at, state_changed_at)
       VALUES ($1, $2, $3, $4, now() - interval '10 days', now() - interval '3 days')
       RETURNING id`,
      [input.organizationId, requisition.rows[0]?.id, candidateId, input.state],
    );
    const candidacyId = candidacy.rows[0]?.id;
    if (candidacyId === undefined) throw new Error("candidacy seed failed");
    await seedApplicationGrant(client, input.organizationId, candidateId);
    if (input.doneInterview === true) {
      await client.query(
        `INSERT INTO interview_slots
           (organization_id, candidacy_id, starts_at, ends_at, status, candidate_response, responded_at, confirmed_at)
         VALUES ($1, $2, now() - interval '1 day', now() - interval '23 hours', 'confirmed', 'accepted',
                 now() - interval '2 days', now() - interval '2 days')`,
        [input.organizationId, candidacyId],
      );
    }
    await client.query(
      `INSERT INTO job_staff_assignments (organization_id, job_id, person_id, role)
       VALUES ($1, $2, $3, 'owner') ON CONFLICT DO NOTHING`,
      [input.organizationId, input.jobId, input.staffPersonId],
    );
    return candidacyId;
  });
}

test("At 390px the status and next moves precede history in the first viewport (D-196)", async ({
  page,
}) => {
  test.setTimeout(180_000);
  const suffix = randomUUID().slice(0, 8);
  const employerEmail = `rail-employer-${suffix}@example.com`;
  await signInBoth(page, employerEmail, "Rail Employer");
  const employer = await personByEmail(employerEmail);
  const jobId = await seedPublishedJob(employer.organizationId, `Rail Order ${suffix}`);
  // An interviewing candidacy whose interview already happened: the decision
  // face renders the interview judgment (the hands) ahead of its evidence
  // rail — the settled fold carries no hands to compare against.
  const candidacyId = await seedRoomScene({
    organizationId: employer.organizationId,
    staffPersonId: employer.id,
    jobId,
    suffix,
    state: "interviewing",
    doneInterview: true,
  });

  const viewport = page.viewportSize();
  try {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`/jobs/${jobId}/pipeline/${candidacyId}`);
    await expect(page.getByTestId("candidacy-state")).toHaveText("Interviewing");
    const nowHeading = await page.getByRole("heading", { name: "Current status" }).boundingBox();
    const movesHeading = await page
      .getByTestId("candidacy-moves")
      .getByRole("heading")
      .boundingBox();
    const timelineHeading = await page.getByRole("heading", { name: "History" }).boundingBox();
    if (nowHeading === null || movesHeading === null || timelineHeading === null) {
      throw new Error("no box");
    }
    // The rail leads: current status, then the moves, then the timeline — and
    // the moves are inside the first screen.
    expect(nowHeading.y).toBeLessThan(movesHeading.y);
    expect(movesHeading.y).toBeLessThan(timelineHeading.y);
    expect(movesHeading.y + movesHeading.height).toBeLessThanOrEqual(844);

    // The same order on the decision face at the same width: the hands (the
    // judgment card) sit above the evidence rail.
    await page.goto(`/org/decisions/advance/${candidacyId}`);
    const hands = page.getByTestId("interview-judgment-card");
    const evidence = page.getByTestId("interview-decision-evidence");
    await expect(hands).toBeVisible();
    await expect(evidence).toBeVisible();
    const handsBox = await hands.boundingBox();
    const evidenceBox = await evidence.boundingBox();
    if (handsBox === null || evidenceBox === null) throw new Error("no box");
    expect(handsBox.y).toBeLessThan(evidenceBox.y);
  } finally {
    if (viewport !== null) await page.setViewportSize(viewport);
  }
});

test("A required screening aspect blocks advancement and links to the decision screen", async ({
  page,
}) => {
  test.setTimeout(180_000);
  const suffix = randomUUID().slice(0, 8);
  const employerEmail = `aspect-employer-${suffix}@example.com`;
  await signInBoth(page, employerEmail, "Aspect Employer");
  const employer = await personByEmail(employerEmail);
  const jobId = await seedPublishedJob(employer.organizationId, `Aspect Gate ${suffix}`);
  const candidacyId = await seedRoomScene({
    organizationId: employer.organizationId,
    staffPersonId: employer.id,
    jobId,
    suffix,
    state: "applied",
    requiredDocAspect: true,
  });

  await page.goto(`/jobs/${jobId}/pipeline/${candidacyId}`);
  await expect(page.getByTestId("shell-header")).toHaveAttribute("data-hydrated", "true");
  await page.getByTestId("transition-screening_passed").click();
  await page.getByTestId("transition-confirm-screening_passed").click();
  // The choke refuses with zero writes; the Banner states it and ends in the
  // door to the face where the aspects are answered.
  const banner = page.getByTestId("candidacy-error");
  await expect(banner).toContainText(
    "This job's document screening has required aspects. Answer them on the decision detail before deciding.",
  );
  await expect(page.getByTestId("candidacy-state")).toHaveText("Selection started");
  const door = page.getByTestId("candidacy-decision-face-link");
  await expect(door).toHaveText("Open the decision screen");
  await expect(door).toHaveAttribute("href", `/org/decisions/advance/${candidacyId}`);
  await door.click();
  await expect(page).toHaveURL(new RegExp(`/org/decisions/advance/${candidacyId}$`));
  await expect(page.getByTestId("doc-judgment-card")).toBeVisible();
});

test("At 320×844 a decision note of at least 60 characters wraps without clipping or horizontal overflow", async ({
  page,
}, testInfo) => {
  test.setTimeout(180_000);
  const suffix = randomUUID().slice(0, 8);
  const employerEmail = `note-wrap-employer-${suffix}@example.com`;
  await signInBoth(page, employerEmail, "Note Wrap Employer");
  const employer = await personByEmail(employerEmail);
  const jobId = await seedPublishedJob(employer.organizationId, `Note Wrap ${suffix}`);
  const candidacyId = await seedRoomScene({
    organizationId: employer.organizationId,
    staffPersonId: employer.id,
    jobId,
    suffix,
    state: "interviewing",
  });
  // A decision note well past the seed's 17–27 characters: the kind the schema's
  // 500-character bound admits and a 320 viewport used to cut after one line.
  const note =
    "The applicant clarified their project management experience with dates, figures and a breakdown of responsibilities.";
  expect(note.length).toBeGreaterThanOrEqual(60);
  await withDb(async (client) => {
    const person = await client.query<{ person_id: string }>(
      "SELECT person_id FROM candidacies WHERE id = $1",
      [candidacyId],
    );
    await client.query(
      `INSERT INTO candidacy_decision_records
         (organization_id, candidacy_id, job_id, person_id, stage,
          aspect_answers, deciding_note, handoff_note, created_at)
       VALUES ($1, $2, $3, $4, 'doc', '[]'::jsonb, $5, NULL, now() - interval '2 days')`,
      [employer.organizationId, candidacyId, jobId, person.rows[0]?.person_id, note],
    );
  });

  const viewport = page.viewportSize();
  try {
    await page.setViewportSize({ width: 320, height: 844 });
    await page.goto(`/jobs/${jobId}/pipeline`);
    const noteLine = page.getByTestId(`room-stage-note-${candidacyId}`);
    await expect(noteLine).toContainText(note);
    const metrics = await noteLine.evaluate((element) => ({
      scrollWidth: element.scrollWidth,
      clientWidth: element.clientWidth,
      height: element.getBoundingClientRect().height,
      lineHeight: Number.parseFloat(getComputedStyle(element).lineHeight),
    }));
    const documentWidths = await page.evaluate(collectPageMetrics);
    testInfo.annotations.push({
      type: "measured",
      description: JSON.stringify({ ...metrics, document: documentWidths }),
    });
    // Not cut: nothing hidden sideways, and the text took more than one line.
    expect(metrics.scrollWidth).toBeLessThanOrEqual(metrics.clientWidth);
    expect(metrics.height).toBeGreaterThan(metrics.lineHeight * 1.5);
    expect(pageOverflowPx(documentWidths)).toBeLessThanOrEqual(0);
  } finally {
    if (viewport !== null) await page.setViewportSize(viewport);
  }
});

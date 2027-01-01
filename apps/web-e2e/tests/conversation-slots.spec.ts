import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import { scenePersonByEmail, seedScenePublishedJob } from "../helpers/candidate-seed";
import { withDb } from "../helpers/db";
import {
  collectPageMetrics,
  PLANTED_WORD,
  PLANTED_WORD_VIEWPORT,
  pageOverflowPx,
  plantedWordProblems,
  plantUnbrokenWord,
  TEXT_SPACING_CSS,
} from "../helpers/reflow-geometry";
import { personByEmail, signIn, signInStaff } from "../helpers/session";

test.describe.configure({ mode: "serial" });

const suffix = randomUUID().slice(0, 8);
const candidateEmail = `slot-candidate-${suffix}@example.com`;
const staffEmail = `slot-staff-${suffix}@example.com`;

let organizationId: string;
let candidatePersonId: string;
let staffPersonId: string;
let jobId: string;
let threadId: string;

/** The scout engagement: published job + scout thread + MUTUAL pair + owner routing. */
async function seedConversationEngagement(): Promise<void> {
  await withDb(async (client) => {
    const { subjectToken: candidateToken } = await scenePersonByEmail(candidateEmail);
    const { subjectToken: staffToken } = await scenePersonByEmail(staffEmail);
    jobId = await seedScenePublishedJob({
      organizationId,
      title: "SRE (interview)",
      description: "Join our founding reliability team.",
      orgName: "Acme Inc.",
    });
    threadId = (
      await client.query<{ id: string }>(
        `INSERT INTO threads (organization_id, subject_kind, subject_ref)
           VALUES ($1, 'job', $2) RETURNING id`,
        [organizationId, jobId],
      )
    ).rows[0]?.id as string;
    // The chat's first topic opens at its birth (one chat per pair, jobs as topics).
    await client.query(
      `INSERT INTO thread_topics (organization_id, thread_id, kind, ref, opened_at)
       SELECT organization_id, id, 'job', subject_ref, created_at FROM threads WHERE id = $1`,
      [threadId],
    );
    await client.query(
      `INSERT INTO thread_participants (organization_id, thread_id, person_id, role)
         VALUES ($1, $2, $3, 'candidate'), ($1, $2, $4, 'employer')`,
      [organizationId, threadId, candidatePersonId, staffPersonId],
    );
    await client.query(
      `INSERT INTO messages (organization_id, thread_id, sender_person_id, body)
         VALUES ($1, $2, $3, 'Your experience caught my eye.')`,
      [organizationId, threadId, staffPersonId],
    );
    // Both sides `interested` — the pair folds MUTUAL (ADR-0084).
    await client.query(
      `INSERT INTO interests
         (organization_id, provenance, occurred_at, actor_token, direction, person_token, job_id, kind)
       VALUES
         ($1, 'provided', now() - interval '2 minutes', $2, 'job_to_person', $3, $4, 'interested'),
         ($1, 'provided', now() - interval '1 minute', $3, 'person_to_job', $3, $4, 'interested')`,
      [organizationId, staffToken, candidateToken, jobId],
    );
    // Use the owner so the interview request has a recipient.
    await client.query(
      `INSERT INTO job_staff_assignments (organization_id, job_id, person_id, role)
         VALUES ($1, $2, $3, 'owner')`,
      [organizationId, jobId, staffPersonId],
    );
  });
}

async function interviewSlots(): Promise<{ status: string; candidate_response: string | null }[]> {
  return await withDb(
    async (client) =>
      (
        await client.query<{ status: string; candidate_response: string | null }>(
          `SELECT s.status, s.candidate_response
           FROM interview_slots s
           JOIN candidacies c ON c.id = s.candidacy_id
           JOIN requisitions r ON r.id = c.requisition_id
          WHERE r.job_id = $1 AND c.person_id = $2
          ORDER BY s.created_at`,
          [jobId, candidatePersonId],
        )
      ).rows,
  );
}

test("Staff propose an interview slot from the conversation (AC6)", async ({ page }) => {
  await signIn(page, candidateEmail, "Taylor Candidate");
  const candidate = await personByEmail(candidateEmail);
  candidatePersonId = candidate.id;
  organizationId = candidate.organizationId;
  await signInStaff(page, staffEmail, "Alex Recruiter");
  staffPersonId = (await personByEmail(staffEmail)).id;
  await seedConversationEngagement();

  await page.goto(`/messages/${threadId}`);
  await expect(page.getByTestId("thread-slot-section")).toBeVisible();
  await expect(page.getByTestId("thread-slots-empty")).toBeVisible();

  // A start at or before now is refused at the date field: the
  // date input's `min` is today in the form's own zone (the hidden
  // timeZone), today's 00:00 passes `min` and is the action's refusal — no
  // Banner, no slot. The zone is named once beside the heading.
  // The hidden zone is the device's only after hydration (SSR says UTC), so
  // read it once the shell beacon says the client rendered.
  await expect(page.getByTestId("shell-header")).toHaveAttribute("data-hydrated", "true");
  const form = page.getByTestId("thread-slot-propose-form");
  const slotZone = await form.locator('input[name="timeZone"]').inputValue();
  const todayInZone = new Intl.DateTimeFormat("en-CA", {
    timeZone: slotZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
  await expect(page.getByTestId("thread-slot-propose-date")).toHaveAttribute("min", todayInZone);
  await expect(page.getByTestId("time-zone-note")).toHaveCount(1);
  await expect(page.getByTestId("time-zone-note")).toContainText(slotZone);
  await page.getByTestId("thread-slot-propose-date").fill(todayInZone);
  await page.getByTestId("thread-slot-propose-start").fill("00:00");
  await page.getByTestId("thread-slot-propose").click();
  await expect(page.getByTestId("thread-slot-propose-date-error")).toHaveAttribute("role", "alert");
  await expect(page.getByTestId("thread-slot-propose-date-error")).toContainText(
    "The start time is already in the past. Choose a date and time ahead.",
  );
  await expect(page.getByTestId("message-error")).toHaveCount(0);
  await expect(page.getByTestId("thread-slots-empty")).toBeVisible();

  // Tomorrow 10:00–10:30 in the device zone (future by construction).
  const tomorrow = new Date(Date.now() + 24 * 60 * 60 * 1000);
  const date = `${tomorrow.getFullYear()}-${String(tomorrow.getMonth() + 1).padStart(2, "0")}-${String(tomorrow.getDate()).padStart(2, "0")}`;
  await page.getByTestId("thread-slot-propose-date").fill(date);
  await page.getByTestId("thread-slot-propose-start").fill("10:00");
  await page.getByTestId("thread-slot-propose-end").fill("10:30");
  await page.getByTestId("thread-slot-propose").click();

  await expect(page.getByTestId("toast").filter({ hasText: "Slot proposed." })).toBeVisible();
  await expect(page.getByTestId("thread-slots")).toBeVisible();
  await expect(page.locator('[data-testid^="thread-slot-status-"]')).toHaveText("Proposed");
  // The refusal left the field once a later start went through.
  await expect(page.getByTestId("thread-slot-propose-date-error")).toHaveCount(0);
  await expect
    .poll(async () => (await interviewSlots()).map((slot) => slot.status))
    .toEqual(["proposed"]);
});

test("The proposed slot's label folds inside its row at 320px with wider text spacing", async ({
  page,
}) => {
  // The label is a child of a wrapping row and as wide as its text. With a
  // year beside a two-digit month and day it is wider than the row, a label
  // no seeded slot has, and the reflow lane opens no thread with a slot. So
  // the unbroken word of that lane is planted here.
  await signInStaff(page, staffEmail, "Alex Recruiter");
  await page.setViewportSize(PLANTED_WORD_VIEWPORT);
  await page.goto(`/messages/${threadId}`);
  await expect(page.getByTestId("shell-header")).toHaveAttribute("data-hydrated", "true");
  const label = page.getByTestId("thread-slots").locator("> li > span").first();
  await expect(label).toBeVisible();
  const testId = await label.getAttribute("data-testid");
  expect(testId).toMatch(/^thread-slot-[0-9a-f]{8}-[0-9a-f-]{27}$/);
  await page.addStyleTag({ content: TEXT_SPACING_CSS });
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  const row = { face: "the thread", testId: testId ?? "" };
  const lines = await page.evaluate(plantUnbrokenWord, {
    rows: [{ testId: row.testId }],
    word: PLANTED_WORD,
  });
  expect(plantedWordProblems([row], lines)).toEqual([]);
  expect(pageOverflowPx(await page.evaluate(collectPageMetrics))).toBeLessThanOrEqual(1);
});

test("The candidate responds from decisions and the job owner receives a notification (AC5)", async ({
  page,
}) => {
  // The candidate cookie coexists with the staff cookie (disjoint realms).
  await signIn(page, candidateEmail, "Taylor Candidate");

  // The room guides the waiting response to /decisions (R2 rail confirmation).
  await page.goto(`/engagements/${jobId}`);
  await expect(page.getByTestId("engagement-next-actor")).toHaveText("You");
  await expect(page.getByTestId("engagement-slot-decide-link")).toHaveAttribute(
    "href",
    "/decisions",
  );

  await page.goto("/decisions");
  await expect(page.getByTestId("shell-header")).toHaveAttribute("data-hydrated", "true");
  const chooseButton = page.locator('[data-testid^="decision-slot-choose-"]');
  await expect(chooseButton).toHaveCount(1);
  await chooseButton.click();

  await expect
    .poll(async () => (await interviewSlots()).map((slot) => slot.candidate_response))
    .toEqual(["accepted"]);
  // The response event reaches the job owner (the decision queue's forward
  // set), keyed on the pair's selection record the first proposal opened —
  // the slot's parent, so the subject is the candidacy, not the job.
  const { subjectToken: staffToken } = await scenePersonByEmail(staffEmail);
  await expect
    .poll(async () =>
      withDb(async (client) => {
        return (
          await client.query(
            `SELECT 1 FROM notification_deliveries d
              JOIN candidacies c ON c.id::text = d.subject_ref
              JOIN requisitions r ON r.id = c.requisition_id
              WHERE d.kind = 'interview_slot_responded' AND d.recipient_token = $1
                AND d.subject_kind = 'candidacy'
                AND r.job_id = $2 AND c.person_id = $3`,
            [staffToken, jobId, candidatePersonId],
          )
        ).rowCount;
      }),
    )
    .toBeGreaterThanOrEqual(1);
});

test("Staff confirm the accepted slot (AC6)", async ({ page }) => {
  await signInStaff(page, staffEmail, "Alex Recruiter");
  await page.goto(`/messages/${threadId}`);
  await expect(page.locator('[data-testid^="thread-slot-response-"]')).toHaveText(
    "Candidate: works",
  );
  await page.locator('[data-testid^="thread-slot-confirm-"]').click();
  await expect(page.getByTestId("toast").filter({ hasText: "Slot confirmed." })).toBeVisible();
  await expect(page.locator('[data-testid^="thread-slot-status-"]')).toHaveText("Confirmed");
  await expect
    .poll(async () => (await interviewSlots()).map((slot) => slot.status))
    .toEqual(["confirmed"]);
});

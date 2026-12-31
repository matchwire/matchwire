import { randomUUID } from "node:crypto";
import { futureSlotStart } from "@matchwire/db/testing/dates";
import { expect, test } from "@playwright/test";
import {
  scenePersonByEmail,
  seedApplicationWithSlot,
  seedScenePublishedJob,
} from "../helpers/candidate-seed";
import { withDb } from "../helpers/db";
import { personByEmail, signIn } from "../helpers/session";

/**
 * Covers an open candidacy's posting face, direct engagement-ledger navigation,
 * terminal withdrawal, completed-history access, slot decisions, and the
 * sign-in redirect of an unauthenticated visit to /applications.
 */

/** Seed a published job in the organization; publication UI is covered separately. */
async function seedPublishedJob(organizationId: string, title: string): Promise<string> {
  return await seedScenePublishedJob({
    organizationId,
    title,
    description: "E2E application journey posting.",
  });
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

async function candidacyStates(personId: string): Promise<string[]> {
  return await withDb(async (client) =>
    (
      await client.query<{ state: string }>(
        `SELECT state FROM candidacies WHERE person_id = $1 ORDER BY created_at, id`,
        [personId],
      )
    ).rows.map((row) => row.state),
  );
}

test("Application timeline and withdrawal leave only the star and mutual indicators", async ({
  page,
}) => {
  test.setTimeout(180_000);
  const suffix = randomUUID().slice(0, 8);
  const candidateEmail = `applicant-${suffix}@example.com`;
  const jobTitle = `Application Journey ${suffix}`;

  // --- An open candidacy on the posting view --------------------------------
  await signIn(page, candidateEmail, "Application Candidate");
  const candidate = await personByEmail(candidateEmail);
  const jobId = await seedPublishedJob(candidate.organizationId, jobTitle);
  await seedCandidacy(candidateEmail, jobId);

  // Self-signup stores open_to_move at creation, so the later direct report
  // link is active without a /conditions detour.
  await page.goto(`/search/${jobId}`);
  // The posting renders the active state with a direct engagement link.
  await expect(page.getByTestId("my-candidacy-state")).toHaveText("Selection started");
  await expect(page.getByTestId("applied-link")).toBeVisible();
  await expect(page.getByTestId("applied-link")).toHaveAttribute("href", `/engagements/${jobId}`);
  expect(await candidacyStates(candidate.id)).toEqual(["applied"]);

  // The seed wrote BOTH halves of the pair, in the canon's order: an
  // application IS the candidate expressing interest, and a selection record
  // only ever stands on a MUTUAL pair — `proposeConversationInterviewSlot`
  // is the one entrance left and refuses anything less.
  const pairInterests = await withDb(async (client) =>
    (
      await client.query<{ direction: string; kind: string }>(
        `SELECT direction, kind FROM interests
          WHERE person_token = (SELECT subject_token FROM persons WHERE id = $1)
            AND job_id = $2
          ORDER BY occurred_at, id`,
        [candidate.id, jobId],
      )
    ).rows.map((row) => `${row.direction}:${row.kind}`),
  );
  expect(pairInterests).toEqual(["person_to_job:interested", "job_to_person:offered"]);

  // --- The direct engagement link opens the ledger without a list hop. -----
  await page.getByTestId("applied-link").click();
  await expect(page).toHaveURL(new RegExp(`/engagements/${jobId}$`));
  await expect(page.getByTestId("engagement-job-title")).toHaveText(jobTitle);
  await expect(page.getByTestId("engagement-via-chip")).toHaveText("Selection started");
  // The ledger carries BOTH sides of the pair the record stands on — the
  // candidate's own verb and the employer's — and hands the next screening
  // move to the counterpart.
  const interestEntries = page.getByTestId("engagement-entry-interest");
  await expect(interestEntries).toHaveCount(2);
  await expect(interestEntries.first()).toBeVisible();
  await expect(interestEntries.first()).toContainText("You expressed interest");
  await expect(interestEntries.last()).toContainText("They proposed a job");
  await expect(page.getByTestId("engagement-next-actor")).toHaveText("Their agent");
  await expect(page.getByTestId("engagement-applied-at")).toBeVisible();

  // Withdraw, so the completed lane below has the ended record to show; the
  // ledger's ended face is engagements.spec.ts's.
  await page.getByTestId("engagement-withdraw-open").click();
  await page.getByTestId("engagement-withdraw-confirm").click();
  await expect.poll(() => candidacyStates(candidate.id)).toEqual(["withdrawn"]);

  // The completed lane keeps full history reachable without a separate list.
  await page.goto("/");
  await expect(page.getByTestId("home-board-ended")).toBeVisible();
  await page.getByTestId("home-board-ended").getByRole("button").click();
  await expect(page.getByTestId(`home-ended-state-${jobId}`)).toHaveText("Withdrawn");
  await page.getByTestId(`home-ended-${jobId}`).click();
  await expect(page).toHaveURL(new RegExp(`/engagements/${jobId}$`));
  await expect(page.getByTestId("engagement-ended-banner")).toBeVisible();
  await expect(page.getByTestId("engagement-entry-transition")).toContainText("Withdrawn");

  // --- Reports link straight to the ledger without a redirect. -------------
  await page.goto("/reports");
  const reportLink = page
    .getByTestId("reports-events")
    .locator(`a[href="/engagements/${jobId}"]`)
    .first();
  await expect(reportLink).toBeVisible();
  await reportLink.click();
  // Direct landing — the href IS the ledger URL, no /applications redirect hop.
  await expect(page).toHaveURL(new RegExp(`/engagements/${jobId}$`));
  await expect(page.getByTestId("engagement-job-title")).toHaveText(jobTitle);

  // Withdrawal leaves the pair mutual, so the candidate cannot send interest again.
  await page.goto(`/search/${jobId}`);
  await expect(page.getByTestId("posting-title")).toHaveText(jobTitle);
  await expect(page.getByTestId("job-star")).toBeVisible();
  await expect(page.getByTestId("my-verb")).toHaveText("Interested");
  await expect(page.getByTestId("mutual-badge")).toBeVisible();
  await expect(page.getByTestId("verb-interested")).toHaveCount(0);
  await expect(page.getByTestId("verb-withdraw-interest")).toHaveCount(0);
  await expect(page.getByTestId("in-progress")).toHaveCount(0);

  // The funnel history landed as append-only capture.
  const transitions = await withDb(
    async (client) =>
      (
        await client.query<{ from_state: string; to_state: string }>(
          `SELECT from_state, to_state FROM candidacy_transitions WHERE job_id = $1`,
          [jobId],
        )
      ).rows,
  );
  expect(transitions).toEqual([{ from_state: "applied", to_state: "withdrawn" }]);
});

test("Shared job view has both actions and preserves the return path", async ({ page }) => {
  test.setTimeout(180_000);
  const suffix = randomUUID().slice(0, 8);
  const candidateEmail = `job-view-${suffix}@example.com`;
  const jobTitle = `Job Shared View ${suffix}`;

  await signIn(page, candidateEmail, "Job View Candidate");
  const candidate = await personByEmail(candidateEmail);
  const jobId = await seedPublishedJob(candidate.organizationId, jobTitle);

  // An untouched posting exposes the two hands and no in-progress branch.
  await page.goto(`/search/${jobId}`);
  await expect(page.getByTestId("in-progress")).toHaveCount(0);
  await expect(page.getByTestId("job-star")).toBeVisible();
  await expect(page.getByTestId("verb-interested")).toBeVisible();

  // Saving interest shows feedback on the star itself (D-095).
  await page.getByTestId("job-star").click();
  await expect(page.getByTestId("toast")).toBeVisible();
  await expect(page.getByTestId("job-star")).toHaveAttribute("data-saved", "true");
  await expect(page.getByTestId("job-star")).toHaveText("Unsave");

  // The round trip needs a ledger to start from: open the candidacy through
  // the database seed.
  await seedCandidacy(candidateEmail, jobId);

  // Engagement rail, posting, and the browser's back preserve the round trip.
  await page.goto(`/engagements/${jobId}`);
  await page.getByTestId("engagement-view-posting").click();
  await expect(page).toHaveURL(new RegExp(`/search/${jobId}\\?from=eng&e=${jobId}$`));
  await expect(page.getByTestId("posting-title")).toHaveText(jobTitle);
  await page.goBack();
  await expect(page).toHaveURL(new RegExp(`/engagements/${jobId}$`));

  // Deliberate posting views do not create impression rows.
  const impressions = await withDb(async (client) =>
    (
      await client.query<{ count: string }>(
        `SELECT count(*) AS count FROM impressions WHERE item_ref = $1`,
        [jobId],
      )
    ).rows.map((row) => Number(row.count)),
  );
  expect(impressions).toEqual([0]);
});

/**
 * Employer-proposed slots appear on the ledger and make the candidate the next
 * actor. Responses go through the decisions write path, update slot state, and
 * return the next move to the counterpart.
 */
test("Interview slots appear on the timeline and decisions record responses", async ({ page }) => {
  test.setTimeout(180_000);
  const suffix = randomUUID().slice(0, 8);
  const candidateEmail = `schedule-candidate-${suffix}@example.com`;
  const jobTitle = `Interview Schedule ${suffix}`;

  await signIn(page, candidateEmail, "Schedule Candidate");
  const candidate = await personByEmail(candidateEmail);
  const jobId = await seedPublishedJob(candidate.organizationId, jobTitle);
  await seedCandidacy(candidateEmail, jobId);
  await page.goto(`/search/${jobId}`);
  await expect(page.getByTestId("my-candidacy-state")).toHaveText("Selection started");

  // Before a proposal, the ledger has no slots and the counterpart moves next.
  await page.goto(`/engagements/${jobId}`);
  await expect(page.getByTestId("engagement-entry-slot")).toHaveCount(0);
  await expect(page.getByTestId("engagement-next-actor")).toHaveText("Their agent");

  // --- The employer proposes two slots through the database seam. -----------
  // Slots must stay in the future on EVERY run — /decisions hides past slots,
  // so a fixed calendar date here expires and breaks the choose semantics
  // (ADR-0140). The day gap keeps the first choose button on the earliest slot.
  const earlySlotStart = futureSlotStart(1);
  const earlySlotEnd = new Date(earlySlotStart.getTime() + 60 * 60 * 1000);
  const lateSlotStart = futureSlotStart(2);
  const candidacyId = await withDb(async (client) => {
    const result = await client.query<{ id: string }>(
      `SELECT id FROM candidacies WHERE person_id = $1`,
      [candidate.id],
    );
    const id = result.rows[0]?.id;
    if (id === undefined) throw new Error("no candidacy");
    await client.query(
      `INSERT INTO interview_slots (organization_id, candidacy_id, starts_at, ends_at)
       VALUES ($1, $2, $3, $4),
              ($1, $2, $5, NULL)`,
      [candidate.organizationId, id, earlySlotStart, earlySlotEnd, lateSlotStart],
    );
    return id;
  });

  await page.reload();
  // An open proposal makes the candidate next and shows both options.
  await expect(page.getByTestId("engagement-next-actor")).toHaveText("You");
  await expect(page.getByTestId("engagement-entry-slot")).toHaveCount(2);

  // --- Respond through the /decisions single write path. --------------------
  await page.goto("/decisions");
  const chooseButtons = page.locator('[data-testid^="decision-slot-choose-"]');
  await expect(chooseButtons.first()).toBeVisible();
  await chooseButtons.first().click();
  await expect(page.getByTestId("toast")).toBeVisible();

  // Choose = accepted on the chosen slot, declined on the rest (one decision).
  await expect
    .poll(async () =>
      (
        await withDb(async (client) =>
          (
            await client.query<{ candidate_response: string | null }>(
              `SELECT candidate_response FROM interview_slots
                WHERE candidacy_id = $1 ORDER BY starts_at, id`,
              [candidacyId],
            )
          ).rows.map((row) => row.candidate_response),
        )
      ).join(","),
    )
    .toBe("accepted,declined");

  // --- The ledger reflects the responses as timeline entries ----------------
  await page.goto(`/engagements/${jobId}`);
  await expect(page.getByTestId("engagement-entry-slot")).toHaveCount(4);
  // No unresponded proposal remains — the move returns to the counterpart.
  await expect(page.getByTestId("engagement-next-actor")).toHaveText("Their agent");
});

// Candidate-shell authentication runs before this redirect.
test("Unauthenticated visits to /applications redirect to /signin", async ({ page }) => {
  await page.goto("/applications");
  await expect(page).toHaveURL("/signin?returnTo=%2Fapplications");
});

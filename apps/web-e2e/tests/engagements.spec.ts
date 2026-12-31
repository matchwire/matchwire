import { randomUUID } from "node:crypto";
import { expect, type Page, test } from "@playwright/test";
import {
  scenePersonByEmail,
  seedApplicationWithSlot,
  seedMutualScene,
  seedScenePublishedJob,
  seedConversationScene,
  type ScenePerson,
} from "../helpers/candidate-seed";
import { withDb } from "../helpers/db";
import { signIn, signInStaff } from "../helpers/session";
import { CANDIDATE_PROFILE_VERSION } from "@matchwire/schema";

/** Everything the withdraw flow may write, scoped to one person. */
async function writeCounts(person: ScenePerson): Promise<Record<string, number>> {
  return await withDb(async (client) => {
    const count = async (sql: string, params: unknown[]): Promise<number> =>
      Number((await client.query<{ count: string }>(sql, params)).rows[0]?.count);
    return {
      interests: await count("SELECT count(*) AS count FROM interests WHERE person_token = $1", [
        person.subjectToken,
      ]),
      candidacies: await count("SELECT count(*) AS count FROM candidacies WHERE person_id = $1", [
        person.id,
      ]),
      transitions: await count(
        `SELECT count(*) AS count FROM candidacy_transitions
          WHERE candidacy_id IN (SELECT id FROM candidacies WHERE person_id = $1)`,
        [person.id],
      ),
    };
  });
}

async function latestInterestKinds(person: ScenePerson, jobId: string): Promise<string[]> {
  return await withDb(async (client) =>
    (
      await client.query<{ kind: string; direction: string }>(
        `SELECT kind, direction FROM interests
          WHERE person_token = $1 AND job_id = $2 AND direction = 'person_to_job'
          ORDER BY occurred_at, created_at, id`,
        [person.subjectToken, jobId],
      )
    ).rows.map((row) => row.kind),
  );
}

/** The two-step flow: open → question visible; returns the question text. */
async function openWithdrawQuestion(page: Page): Promise<string> {
  await expect(page.getByTestId("shell-header")).toHaveAttribute("data-hydrated", "true");
  await page.getByTestId("engagement-withdraw-open").click();
  const question = page.getByTestId("engagement-withdraw-question");
  await expect(question).toBeVisible();
  return (await question.textContent()) ?? "";
}

test("The ledger shows events in order and whose turn it is, cancel writes nothing and withdrawal ends selection", async ({
  page,
}) => {
  test.setTimeout(120_000);
  const suffix = randomUUID().slice(0, 8);
  const email = `engagement-candidacy-${suffix}@example.com`;
  await signIn(page, email, "Engagement Candidacy");
  const candidate = await scenePersonByEmail(email);
  const jobId = await seedScenePublishedJob({
    organizationId: candidate.organizationId,
    title: `Engagement Ledger ${suffix}`,
  });
  // A backdated application + two open slot proposals: multiple entries with
  // a deterministic chronology, and the next move on the candidate.
  await seedApplicationWithSlot({
    candidate,
    jobId,
    appliedDaysAgo: 2,
    slots: [
      { inDays: 9, startHour: 10, lengthHours: 1 },
      { inDays: 10, startHour: 14, lengthHours: 1 },
    ],
  });

  await page.goto(`/engagements/${jobId}`);
  await expect(page.getByTestId("engagement-via-chip")).toHaveText("Selection started");
  // Ascending chronology: the pair's two interest entries (2 days ago — the
  // candidate's own verb, then the employer's, which is what makes the pair
  // mutual and lets the record stand at all) lead, the two slot proposals
  // (today) follow.
  const entries = page.getByTestId("engagement-timeline").locator("li");
  await expect(entries).toHaveCount(4);
  expect(
    await entries.evaluateAll((items) => items.map((item) => item.getAttribute("data-testid"))),
  ).toEqual([
    "engagement-entry-interest",
    "engagement-entry-interest",
    "engagement-entry-slot",
    "engagement-entry-slot",
  ]);
  // An unresponded proposal puts the candidate on the move.
  await expect(page.getByTestId("engagement-next-actor")).toHaveText("You");

  // --- Step 2 CANCEL is pure UI state: zero writes. -------------------------
  const before = await writeCounts(candidate);
  const question = await openWithdrawQuestion(page);
  expect(question).toContain("cannot be undone");
  await page.locator("[data-confirm-armed]").getByRole("button", { name: "Cancel" }).click();
  await expect(page.getByTestId("engagement-withdraw-question")).toHaveCount(0);
  await expect(page.getByTestId("engagement-withdraw-open")).toBeVisible();
  expect(await writeCounts(candidate)).toEqual(before);

  // --- Confirm on the candidacy branch: terminal, no undo. ------------------
  await openWithdrawQuestion(page);
  await page.getByTestId("engagement-withdraw-confirm").click();
  await expect(page.getByTestId("engagement-ended-banner")).toContainText(
    "This engagement has ended. The record remains.",
  );
  await expect(page.getByTestId("toast-action")).toHaveCount(0);
  await expect(page.getByTestId("engagement-entry-transition")).toContainText("Withdrawn");
  await expect
    .poll(async () =>
      (
        await withDb(async (client) =>
          (
            await client.query<{ state: string }>(
              "SELECT state FROM candidacies WHERE person_id = $1",
              [candidate.id],
            )
          ).rows.map((row) => row.state),
        )
      ).join(","),
    )
    .toBe("withdrawn");
});

test("Cancelling a confirmed interview updates the card and records the quoted availability on both sides", async ({
  page,
}) => {
  test.setTimeout(120_000);
  const suffix = randomUUID().slice(0, 8);
  const email = `engagement-cancel-${suffix}@example.com`;
  await signIn(page, email, "Engagement Cancel");
  const candidate = await scenePersonByEmail(email);
  const jobId = await seedScenePublishedJob({
    organizationId: candidate.organizationId,
    title: `Engagement Cancel ${suffix}`,
  });
  // The pair's chat, so the company's room can show the cancellation's line
  // and the quote (the scout scene's staff person sends the first message).
  const sender = await withDb(async (client) => {
    const row = (
      await client.query<{ id: string }>(
        `INSERT INTO persons (name, email, resume) VALUES ('Jamie Reed', $1, $2) RETURNING id`,
        [
          `engagement-cancel-scout-${suffix}@example.com`,
          JSON.stringify({
            schemaVersion: CANDIDATE_PROFILE_VERSION,
            basics: { name: "Jamie Reed" },
          }),
        ],
      )
    ).rows[0];
    if (row === undefined) throw new Error("scout seed failed");
    return row;
  });
  await withDb(async (client) => {
    await client.query(
      `INSERT INTO org_memberships (organization_id, person_id, role, onboarded_at)
         VALUES ($1, $2, 'member', now()) ON CONFLICT DO NOTHING`,
      [candidate.organizationId, sender.id],
    );
    await client.query(
      `INSERT INTO job_staff_assignments (organization_id, job_id, person_id, role)
         VALUES ($1, $2, $3, 'interviewer') ON CONFLICT DO NOTHING`,
      [candidate.organizationId, jobId, sender.id],
    );
  });
  const { threadId } = await seedConversationScene({
    candidate,
    senderPersonId: sender.id,
    jobId,
    body: "I am reaching out after reading your profile.",
    daysAgo: 3,
  });
  // Dated at now: the pair's stream appends in order, and the scout scene's
  // rows already sit three days back.
  await seedApplicationWithSlot({
    candidate,
    jobId,
    slots: [{ inDays: 9, startHour: 10, lengthHours: 1 }],
    respond: "accepted",
    confirmFirst: true,
  });
  const slotId = await withDb(
    async (client) =>
      (
        await client.query<{ id: string }>(
          `SELECT s.id FROM interview_slots s JOIN candidacies c ON c.id = s.candidacy_id
          WHERE c.person_id = $1 ORDER BY s.starts_at LIMIT 1`,
          [candidate.id],
        )
      ).rows[0]?.id,
  );
  if (slotId === undefined) throw new Error("no slot seeded");

  await page.goto(`/engagements/${jobId}`);
  await expect(page.getByTestId("shell-header")).toHaveAttribute("data-hydrated", "true");
  await expect(page.getByTestId("engagement-confirmed-slot")).toContainText("Confirmed schedule");
  await expect(page.getByTestId("engagement-interview-started")).toHaveCount(0);

  // Keeping the appointment leaves the card unchanged. That it sends nothing
  // is held by `engagement-detail.cancel.test.tsx` in apps/web.
  await page.getByTestId("engagement-cancel-interview-open").click();
  await expect(page.getByTestId("engagement-cancel-interview-question")).toContainText(
    "cannot be undone",
  );
  await page.locator("[data-confirm-armed]").getByRole("button", { name: "Keep it" }).click();
  await expect(page.getByTestId("engagement-cancel-interview-question")).toHaveCount(0);
  await expect(page.getByTestId("engagement-confirmed-slot")).toBeVisible();

  // The cancel with the words: terminal (no undo action on the toast).
  await page.getByTestId("engagement-cancel-interview-open").click();
  await page.getByTestId("engagement-cancel-interview-note").fill("Weekdays after 7 pm");
  await page.getByTestId("engagement-cancel-interview-confirm").click();
  await expect(page.getByTestId("toast").filter({ hasText: "Interview cancelled." })).toBeVisible();
  await expect(page.getByTestId("toast-action")).toHaveCount(0);
  await expect(page.getByTestId("engagement-cancelled-interview")).toContainText(
    /You cancelled the interview on .+\. The next schedule will come from the company\./,
  );
  await expect(page.getByTestId("engagement-availability-note")).toContainText(
    // copy-free: the card quotes the availability entered above.
    "Time bands you told the company: “Weekdays after 7 pm”",
  );
  await expect(page.getByTestId("engagement-confirmed-slot")).toHaveCount(0);
  await expect(page.getByTestId("engagement-cancel-interview-open")).toHaveCount(0);
  await expect(page.getByTestId("engagement-stage-chip")).toContainText("Scheduling");
  await expect(page.getByTestId("engagement-next-what")).toContainText(
    "Waiting for the company's next slot proposals",
  );
  await expect(page.locator("main")).not.toContainText("In screening");
  // copy-free: this fragment identifies the document screening wait.
  await expect(page.locator("main")).not.toContainText("document screening");
  await expect(page.getByTestId("engagement-timeline")).toContainText(
    "You cancelled the interview",
  );
  // copy-free: the timeline includes the availability entered above.
  await expect(page.getByTestId("engagement-timeline")).toContainText("Weekdays after 7 pm");

  await expect
    .poll(async () =>
      (
        await withDb(async (client) =>
          (
            await client.query<{
              status: string;
              cancelled_by: string | null;
              note: string | null;
            }>(
              `SELECT s.status, s.cancelled_by, s.candidate_availability_note AS note
                 FROM interview_slots s JOIN candidacies c ON c.id = s.candidacy_id
                WHERE c.person_id = $1`,
              [candidate.id],
            )
          ).rows.map((row) => `${row.status}:${row.cancelled_by}:${row.note}`),
        )
      ).join(","),
    )
    // copy-free: join the stored status, actor and availability.
    .toBe("cancelled:candidate:Weekdays after 7 pm");

  // The company's side of the same fact (D-139): the no-schedule card on
  // /org/decisions with the person's words quoted.
  const staffEmail = `engagement-cancel-staff-${suffix}@example.com`;
  await signInStaff(page, staffEmail, "Engagement Staff");
  // The queue is addressed to the job's owners: this staff member owns the job.
  const staff = await scenePersonByEmail(staffEmail);
  await withDb((client) =>
    client.query(
      `INSERT INTO job_staff_assignments (organization_id, job_id, person_id, role)
         VALUES ($1, $2, $3, 'owner') ON CONFLICT DO NOTHING`,
      [candidate.organizationId, jobId, staff.id],
    ),
  );
  await page.goto("/org/decisions");
  await expect(page.getByTestId("decision-no-schedule-brief").first()).toBeVisible();
  await expect(page.getByTestId("decision-schedule-availability-note").first()).toContainText(
    // copy-free: the card quotes the candidate's availability after their name.
    '"Weekdays after 7 pm"',
  );
  await page.goto(`/messages/${threadId}`);
  const candidateLabel = await page.getByTestId("thread-candidate").innerText();
  await expect(page.getByTestId(`thread-slot-cancelled-${slotId}`)).toContainText(
    // copy-free: the cancellation uses the same disclosed label as the thread heading.
    `Cancelled by ${candidateLabel} (`,
  );
  // copy-free: the history quotes the availability after the candidate's name.
  await expect(page.locator("main")).toContainText('"Weekdays after 7 pm"');
});

test("Mutual interest with a thread offers no withdrawal and keeps the interest active", async ({
  page,
}) => {
  test.setTimeout(120_000);
  const suffix = randomUUID().slice(0, 8);
  const email = `engagement-scout-${suffix}@example.com`;
  await signIn(page, email, "Engagement Scout");
  const candidate = await scenePersonByEmail(email);
  const staff = await withDb(async (client) => {
    const row = (
      await client.query<{ id: string }>(
        `INSERT INTO persons (name, email, resume)
         VALUES ('Jamie Reed', $1, $2) RETURNING id`,
        [
          `engagement-scout-staff-${suffix}@example.com`,
          JSON.stringify({
            schemaVersion: CANDIDATE_PROFILE_VERSION,
            basics: { name: "Jamie Reed" },
          }),
        ],
      )
    ).rows[0];
    if (row === undefined) throw new Error("staff seed failed");
    return row;
  });
  const jobId = await seedScenePublishedJob({
    organizationId: candidate.organizationId,
    title: `Engagement Scout ${suffix}`,
  });
  await withDb(async (client) => {
    await client.query(
      `INSERT INTO org_memberships (organization_id, person_id, role, onboarded_at)
         VALUES ($1, $2, 'member', now()) ON CONFLICT DO NOTHING`,
      [candidate.organizationId, staff.id],
    );
    await client.query(
      `INSERT INTO job_staff_assignments (organization_id, job_id, person_id, role)
         VALUES ($1, $2, $3, 'interviewer') ON CONFLICT DO NOTHING`,
      [candidate.organizationId, jobId, staff.id],
    );
  });
  await seedConversationScene({
    candidate,
    senderPersonId: staff.id,
    jobId,
    body: "I am reaching out after reading your profile.",
    daysAgo: 3,
  });
  // The candidate's accepting verb turns the untriaged scout into a readable
  // engagement (thread + mutual pair, still NO candidacy). The scout already
  // carries the job side, so only the person side lands (at "now" — the pair
  // has prior events, ADR-0084's order guard).
  await seedMutualScene({ candidate, staffToken: candidate.subjectToken, jobId });

  await page.goto(`/engagements/${jobId}`);
  // Arm-based via (ADR-0142): a candidacy-less row is a mutual pair and reads
  // Mutual interest, also when it has a thread.
  await expect(page.getByTestId("engagement-via-chip")).toHaveText("Mutual interest");
  await expect(page.getByTestId("shell-header")).toHaveAttribute("data-hydrated", "true");

  // A candidacy-less engagement is a mutual pair, and mutual interest is a
  // fixed fact the candidate cannot dissolve (D-059): the rail draws no withdrawal
  // hand, and the pair's interests stay as they were — no candidacy anywhere.
  await expect(page.getByTestId("engagement-add-profile")).toBeVisible();
  await expect(page.getByTestId("engagement-withdraw-open")).toHaveCount(0);
  expect(await latestInterestKinds(candidate, jobId)).toEqual(["interested"]);
  expect(
    await withDb(async (client) =>
      Number(
        (
          await client.query<{ count: string }>(
            "SELECT count(*) AS count FROM candidacies WHERE person_id = $1",
            [candidate.id],
          )
        ).rows[0]?.count,
      ),
    ),
  ).toBe(0);
});

test("An unrelated job returns 404 without revealing its existence", async ({ page }) => {
  const suffix = randomUUID().slice(0, 8);
  const email = `engagement-404-${suffix}@example.com`;
  await signIn(page, email, "Engagement NotFound");
  const candidate = await scenePersonByEmail(email);
  // A published job the candidate has NO relation with — indistinguishable
  // from a nonexistent id.
  const strangerJob = await seedScenePublishedJob({
    organizationId: candidate.organizationId,
    title: `Engagement Stranger ${suffix}`,
  });

  // A nonexistent or malformed id answers the same 404 in the loader's
  // integration test; one walk here reads the face.
  await page.goto(`/engagements/${strangerJob}`);
  await expect(page.getByText("Engagement not found.")).toBeVisible();
  // The candidate shell's boundary names the face in the tab, as the staff
  // shell does: the thrown 404 cuts the child's `meta` out of `<Meta>`.
  await expect(page).toHaveTitle("Not found — matchwire");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Page not found");
  // Without an error the child's `meta` still wins over the shell's.
  await page.goto("/conditions");
  await expect(page).toHaveTitle(/^.+ — matchwire$/);
  await expect(page).not.toHaveTitle(/^(Error|Not found|No access) — /);
});

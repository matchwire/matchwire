import { randomUUID } from "node:crypto";
import { expect, type Page, test } from "@playwright/test";
import { seedApplicationGrant, withDb } from "../helpers/db";
import { personByEmail, signInBoth } from "../helpers/session";
import { CANDIDATE_PROFILE_VERSION, JOB_POSTING_VERSION } from "@matchwire/schema";

test.describe.configure({ mode: "serial" });

const suffix = randomUUID().slice(0, 8);
const viewerEmail = `staff-home-viewer-${suffix}@example.com`;

/** Serial-state carried across tests (fresh contexts per test). */
let organizationId = "";
let jobA = "";
let jobB = "";
let jobC = "";
let jobD = "";

async function seedPerson(
  name: string,
  email: string,
): Promise<{ id: string; subjectToken: string }> {
  return await withDb(async (client) => {
    const result = await client.query<{ id: string; subject_token: string }>(
      `INSERT INTO persons (name, email, resume)
       VALUES ($1, $2, $3) RETURNING id, subject_token`,
      [name, email, JSON.stringify({ schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name } })],
    );
    const row = result.rows[0];
    if (row === undefined) throw new Error("person seed failed");
    return { id: row.id, subjectToken: row.subject_token };
  });
}

async function seedJob(title: string, publishedAgo: string | null): Promise<string> {
  return await withDb(async (client) => {
    const result = await client.query<{ id: string }>(
      `INSERT INTO jobs (organization_id, title, posting, published_at)
       VALUES ($1, $2, $3, ${publishedAgo === null ? "NULL" : `now() - interval '${publishedAgo}'`})
       RETURNING id`,
      [
        organizationId,
        title,
        JSON.stringify({
          schemaVersion: JOB_POSTING_VERSION,
          title,
          description: "E2E staff home board posting.",
          hiringOrganization: { name: "matchwire" },
        }),
      ],
    );
    const id = result.rows[0]?.id;
    if (id === undefined) throw new Error("job seed failed");
    return id;
  });
}

/** One raw candidacy on `jobId` — an advance decision aged `ago`. */
async function seedCandidacy(
  jobId: string,
  personId: string,
  state: "applied" | "interviewing",
  ago: string,
): Promise<void> {
  await withDb(async (client) => {
    const requisition = await client.query<{ id: string }>(
      `INSERT INTO requisitions (organization_id, job_id) VALUES ($1, $2)
       ON CONFLICT (organization_id, job_id) DO UPDATE SET state = requisitions.state
       RETURNING id`,
      [organizationId, jobId],
    );
    await client.query(
      `INSERT INTO candidacies
         (organization_id, requisition_id, person_id, state, applied_at, state_changed_at)
       VALUES ($1, $2, $3, $4, now() - interval '${ago}', now() - interval '${ago}')`,
      [organizationId, requisition.rows[0]?.id, personId, state],
    );
    await seedApplicationGrant(client, organizationId, personId);
  });
}

async function signInViewer(page: Page): Promise<void> {
  await signInBoth(page, viewerEmail, "Staff Home Viewer");
}

test("the status strip shows the published count and the report door", async ({ page }) => {
  test.setTimeout(240_000);
  await signInViewer(page);
  const viewer = await personByEmail(viewerEmail);
  organizationId = viewer.organizationId;
  const hanako = await seedPerson("Hanako Hoshino", `staff-home-owner-${suffix}@example.com`);
  // Addressee copy includes full members and excludes evaluators. This one is
  // a seeded person who never signs in, so the roster row is written here.
  await withDb((client) =>
    client.query(
      `INSERT INTO org_memberships (organization_id, person_id, role, onboarded_at)
         VALUES ($1, $2, 'member', now()) ON CONFLICT DO NOTHING`,
      [organizationId, hanako.id],
    ),
  );

  // Job A is stalled at interviewing for 15 days. It seeds four candidacies but
  // routes THREE advance decisions to the viewer (its owner): the `interviewing`
  // one supplies only with a confirmed, already-started interview slot that has
  // no employer verdict yet, and none is seeded here.
  jobA = await seedJob(`Staff Home Stalled ${suffix}`, "20 days");
  await withDb((client) =>
    client.query(
      `INSERT INTO job_staff_assignments (organization_id, job_id, person_id, role)
       VALUES ($1, $2, $3, 'owner')`,
      [organizationId, jobA, viewer.id],
    ),
  );
  const candidateNames = [
    "Applicant One",
    "Applicant Two",
    "Applicant Three",
    "Applicant Four",
  ] as const;
  for (const [index, name] of candidateNames.entries()) {
    const candidate = await seedPerson(name, `staff-home-candidate-${index}-${suffix}@example.com`);
    await seedCandidacy(jobA, candidate.id, index === 0 ? "interviewing" : "applied", "15 days");
  }

  // Job B waits four days for Hanako (its owner), safely beyond the
  // three-day floor boundary.
  jobB = await seedJob(`Staff Home Pending ${suffix}`, "5 days");
  await withDb((client) =>
    client.query(
      `INSERT INTO job_staff_assignments (organization_id, job_id, person_id, role)
       VALUES ($1, $2, $3, 'owner')`,
      [organizationId, jobB, hanako.id],
    ),
  );
  const waiting = await seedPerson(
    "Applicant Five",
    `staff-home-candidate-b-${suffix}@example.com`,
  );
  await seedCandidacy(jobB, waiting.id, "applied", "4 days 1 hour");

  // Job C is published, recently active and has no pending decision.
  jobC = await seedJob(`Staff Home Active ${suffix}`, "2 days");

  // Job D is an unpublished draft in preparing state.
  jobD = await seedJob(`Staff Home Draft ${suffix}`, null);

  // Mirror the organization-wide predicate used by the implementation. This fixture
  // assumes one requisition per job; update the mirror if another suite changes that.
  const publishedCount = await withDb(async (client) => {
    const published = await client.query<{ count: string }>(
      `SELECT count(*) AS count FROM jobs j
        WHERE j.organization_id = $1 AND j.published_at IS NOT NULL
          AND NOT EXISTS (
            SELECT 1 FROM requisitions r
             WHERE r.organization_id = $1 AND r.job_id = j.id AND r.state IN ('filled', 'closed'))`,
      [organizationId],
    );
    return Number(published.rows[0]?.count ?? 0);
  });

  await page.goto("/org");
  await expect(page.getByTestId("home-status-strip")).toBeVisible();
  await expect(page.getByTestId("home-published-count")).toHaveText(`${publishedCount}`);
  const reportLink = page.getByTestId("home-report-link");
  await expect(reportLink).toContainText("View the report");
  await expect(reportLink.getByTestId("home-published-count")).toBeVisible();
  await expect(reportLink).toHaveAttribute("href", "/report");
});

test("the job board renders attention→moving→preparing with the stall reason and the addressee", async ({
  page,
}) => {
  test.setTimeout(180_000);
  await signInViewer(page);

  const expectedBoardCount = await withDb(async (client) => {
    const result = await client.query<{ count: string }>(
      `SELECT count(*) AS count FROM jobs j
        WHERE j.organization_id = $1
          AND NOT EXISTS (
            SELECT 1 FROM requisitions r
             WHERE r.organization_id = $1 AND r.job_id = j.id AND r.state IN ('filled', 'closed'))
          AND NOT (j.published_at IS NULL AND EXISTS (
            SELECT 1 FROM candidacies c
              JOIN requisitions r2 ON r2.id = c.requisition_id
             WHERE r2.organization_id = $1 AND r2.job_id = j.id AND c.state = 'converted'))`,
      [organizationId],
    );
    return Number(result.rows[0]?.count ?? 0);
  });

  await page.goto("/org");
  await expect(page.getByTestId("home-board")).toBeVisible();
  await expect(page.getByTestId("home-board-count")).toHaveText(
    // copy-free: the board count is measured from the seeded jobs.
    `${expectedBoardCount} excluding closed`,
  );

  // All non-empty groups retain attention, moving, preparing DOM order.
  const groups = page.locator('[data-testid^="home-board-group-"]');
  await expect(groups).toHaveCount(3);
  await expect(groups.nth(0)).toHaveAttribute("data-testid", "home-board-group-attention");
  await expect(groups.nth(1)).toHaveAttribute("data-testid", "home-board-group-moving");
  await expect(groups.nth(2)).toHaveAttribute("data-testid", "home-board-group-preparing");

  // Stalled evidence reads the seeded days off the board; the row's stage and
  // the waiting row's shape are home.test.tsx's.
  const attention = page.getByTestId("home-board-group-attention");
  await expect(attention.getByTestId(`home-board-job-${jobA}`)).toBeVisible();
  // copy-free: the seeded last action was 15 days ago.
  await expect(page.getByTestId(`home-board-stall-${jobA}`)).toContainText(
    "No activity for 15 days",
  );

  // Pending-decision evidence names the seeded addressee.
  await expect(attention.getByTestId(`home-board-job-${jobB}`)).toBeVisible();
  await expect(
    page.getByTestId(`home-board-decision-names-${jobB}`).getByTestId("person-chip"),
  ).toContainText("Hanako Hoshino"); // copy-free: the seeded job owner receives this decision.

  // Moving and preparing jobs appear in their respective groups; preparing names draft state.
  await expect(
    page.getByTestId("home-board-group-moving").getByTestId(`home-board-job-${jobC}`),
  ).toBeVisible();
  const preparing = page.getByTestId("home-board-group-preparing");
  await expect(preparing.getByTestId(`home-board-job-${jobD}`)).toBeVisible();
  await expect(preparing).toContainText("This draft is not published yet.");
});

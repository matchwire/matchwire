import { randomUUID } from "node:crypto";
import { expect, type Page, test } from "@playwright/test";
import { scenePersonByEmail } from "../helpers/candidate-seed";
import { seedApplicationGrant, surfaceCandidate, withDb } from "../helpers/db";
import { signIn, signInStaff } from "../helpers/session";
import { JOB_POSTING_VERSION } from "@matchwire/schema";

/** No element may overflow the viewport horizontally (375px discipline). */
async function worstHorizontalOverflow(page: Page): Promise<number> {
  return await page.evaluate(() => {
    const limit = document.documentElement.offsetWidth + 1;
    const main = document.querySelector("main");
    if (main === null) return Number.POSITIVE_INFINITY;
    let worst = 0;
    for (const el of [main, ...Array.from(main.querySelectorAll("*"))]) {
      const rect = el.getBoundingClientRect();
      worst = Math.max(worst, rect.right - limit, -rect.left - 1);
    }
    return worst;
  });
}

test("Staff see condition text and verdicts on both pages at 375px with wrapping, candidates see neither", async ({
  page,
  browser,
}) => {
  test.setTimeout(180_000);
  const suffix = randomUUID().slice(0, 8);
  const staffEmail = `conditions-staff-${suffix}@example.com`;
  const candidateEmail = `conditions-candidate-${suffix}@example.com`;
  const candidateName = `Casey Candidate ${suffix}`;

  // The candidate lives in its OWN browser context: the candidate cookie and
  // the staff cookie must never meet, so each realm reads its own face.
  const candidateContext = await browser.newContext({ locale: "en-US" });
  const candidatePage = await candidateContext.newPage();
  await signIn(candidatePage, candidateEmail, candidateName);
  // Open and registered on the location axis (JP-13): the JP-01 rule below
  // reads Does not apply for this person, the openToWork gate admits the rows.
  await withDb((client) =>
    client.query(`UPDATE persons SET resume = resume || $2::jsonb WHERE email = $1`, [
      candidateEmail,
      JSON.stringify({
        openToWork: true,
        mobility: "actively_looking",
        desiredLocations: ["JP-13"],
        skills: [{ name: "TypeScript", provenance: "provided" }],
        // Work experience satisfies the readiness check.
        work: [{ name: "Conditions Inc.", position: "Engineer", provenance: "provided" }],
      }),
    ]),
  );
  const candidate = await scenePersonByEmail(candidateEmail);

  await signInStaff(page, staffEmail, `Harper Staff ${suffix}`);
  const staff = await scenePersonByEmail(staffEmail);
  const organizationId = staff.organizationId;

  // One published job with two registered rows: a live `auto` location rule
  // (JP-01) and an unsupported row whose text is the 256-character ceiling.
  const jobTitle = `Conditions Engineer ${suffix}`;
  const autoText = "Can work in Hokkaido";
  // Seeded row texts — the staff's own words, never product copy.
  const otherHead = "At least three years of experience with Go";
  const longText = otherHead.padEnd(256, ".");
  const { jobId, autoId, otherId, candidacyId } = await withDb(async (client) => {
    const job = (
      await client.query<{ id: string }>(
        `INSERT INTO jobs (organization_id, title, posting, published_at)
         VALUES ($1, $2, $3, now()) RETURNING id`,
        [
          organizationId,
          jobTitle,
          JSON.stringify({
            schemaVersion: JOB_POSTING_VERSION,
            title: jobTitle,
            description: "A job with private hiring conditions.",
            hiringOrganization: { name: "matchwire" },
            jobLocation: "JP-13",
            remote: "hybrid",
            employmentType: "FULL_TIME",
            baseSalary: { currency: "JPY", unit: "YEAR", min: 6_000_000, max: 10_000_000 },
          }),
        ],
      )
    ).rows[0];
    if (job === undefined) throw new Error("job seed failed");
    const rows = (
      await client.query<{ id: string; position: number }>(
        `INSERT INTO job_conditions
           (organization_id, job_id, text, position, classification, enabled, rule)
         VALUES ($1, $2, $3, 0, 'auto', true,
                 '{"when":[{"field":"location","anyOf":["JP-01"]}]}'::jsonb),
                ($1, $2, $4, 1, 'unsupported', true, NULL)
         RETURNING id, position`,
        [organizationId, job.id, autoText, longText],
      )
    ).rows;
    const autoId = rows.find((row) => row.position === 0)?.id;
    const otherId = rows.find((row) => row.position === 1)?.id;
    if (autoId === undefined || otherId === undefined) throw new Error("condition seed failed");
    // The applied candidacy = the staff's advance decision (document screening).
    const requisition = (
      await client.query<{ id: string }>(
        `INSERT INTO requisitions (organization_id, job_id) VALUES ($1, $2) RETURNING id`,
        [organizationId, job.id],
      )
    ).rows[0];
    const candidacy = (
      await client.query<{ id: string }>(
        `INSERT INTO candidacies
           (organization_id, requisition_id, person_id, state, applied_at, state_changed_at)
         VALUES ($1, $2, $3, 'applied', now(), now()) RETURNING id`,
        [organizationId, requisition?.id, candidate.id],
      )
    ).rows[0];
    if (candidacy === undefined) throw new Error("candidacy seed failed");
    await seedApplicationGrant(client, organizationId, candidate.id);
    // Advance decisions route to the job's owners: the staff viewer takes the seat.
    await client.query(
      `INSERT INTO job_staff_assignments (organization_id, job_id, person_id, role)
       VALUES ($1, $2, $3, 'owner') ON CONFLICT DO NOTHING`,
      [organizationId, job.id, staff.id],
    );
    return { jobId: job.id, autoId, otherId, candidacyId: candidacy.id };
  });
  // A selection record follows a match: one of the organization's jobs drew the candidate.
  await surfaceCandidate(organizationId, candidate.id);

  // --- 1. the candidate room's comparison table: the rows under the five axes -------
  await page.goto(`/candidates/${candidate.id}?job=${jobId}`);
  await expect(page.getByTestId("room-match-list")).toBeVisible();
  await expect(page.getByTestId("room-condition-list")).toBeVisible();
  await expect(page.getByTestId(`match-row-condition-${autoId}`)).toContainText(autoText);
  await expect(page.getByTestId(`match-verdict-condition-${autoId}`)).toHaveText("Does not apply");
  await expect(page.getByTestId(`match-row-condition-${otherId}`)).toContainText(longText);
  await expect(page.getByTestId(`match-verdict-condition-${otherId}`)).toHaveText("Not automated");
  // The five-axis stack is intact under the new rows.
  await expect(page.getByTestId("match-verdict-location")).toHaveText("Match");
  // 375px: the 256-character original wraps in place, nothing scrolls sideways.
  await page.setViewportSize({ width: 375, height: 812 });
  await page.goto(`/candidates/${candidate.id}?job=${jobId}`);
  await expect(page.getByTestId("room-condition-list")).toBeVisible();
  expect(await worstHorizontalOverflow(page)).toBeLessThanOrEqual(0);
  await page.setViewportSize({ width: 1280, height: 900 });

  // --- 2. the staff advance decision detail: the rows after Band B -----------
  await page.goto(`/org/decisions/advance/${candidacyId}`);
  await expect(page.getByTestId("match-band-conditions")).toBeVisible();
  await expect(page.getByTestId("decision-condition-list")).toBeVisible();
  await expect(page.getByTestId(`match-verdict-condition-${autoId}`)).toHaveText("Does not apply");
  await expect(page.getByTestId(`match-verdict-condition-${otherId}`)).toHaveText("Not automated");
  await page.setViewportSize({ width: 375, height: 812 });
  await page.goto(`/org/decisions/advance/${candidacyId}`);
  await expect(page.getByTestId("decision-condition-list")).toBeVisible();
  expect(await worstHorizontalOverflow(page)).toBeLessThanOrEqual(0);

  // --- 3. the candidate's own faces carry none of it ------------------------
  // The job page the candidate reads (the posting's own conditions travel;
  // the employer's registered rows do not).
  await candidatePage.goto(`/search/${jobId}`);
  await expect(candidatePage.getByRole("heading", { name: jobTitle }).first()).toBeVisible();
  await expect(candidatePage.locator("body")).not.toContainText(autoText);
  await expect(candidatePage.locator("body")).not.toContainText(otherHead);
  await expect(candidatePage.locator("body")).not.toContainText("Registered conditions");
  // The candidate's decision over the same job (the staff proposes; a
  // proposed job stands as the candidate's match card, whose page is the job
  // page — the company's seat holds terms alone).
  await withDb((client) =>
    client.query(
      `INSERT INTO interests
         (organization_id, provenance, occurred_at, actor_token, direction, person_token, job_id, kind)
       VALUES ($1, 'provided', now(), $2, 'job_to_person', $3, $4, 'offered')`,
      [organizationId, staff.subjectToken, candidate.subjectToken, jobId],
    ),
  );
  for (const url of ["/decisions?tab=match", `/search/${jobId}`]) {
    await candidatePage.goto(url);
    if (url.startsWith("/decisions")) {
      await expect(candidatePage.getByTestId(`decision-card-match-${jobId}`)).toContainText(
        jobTitle,
      );
    } else {
      await expect(candidatePage.getByTestId("verb-pass-match")).toBeVisible();
    }
    await expect(candidatePage.locator("body")).toContainText(jobTitle);
    await expect(candidatePage.locator("body")).not.toContainText(autoText);
    await expect(candidatePage.locator("body")).not.toContainText(otherHead);
    await expect(candidatePage.locator("body")).not.toContainText("Registered conditions");
  }
  await candidateContext.close();
});

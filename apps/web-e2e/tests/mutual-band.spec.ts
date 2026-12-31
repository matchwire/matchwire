import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import { seedScenePublishedJob } from "../helpers/candidate-seed";
import { withDb } from "../helpers/db";
import { personByEmail, signInStaff } from "../helpers/session";
import { CANDIDATE_PROFILE_VERSION } from "@matchwire/schema";

/** A person already interested in the job represents one side of the pair. */
async function seedInterestedCandidate(
  jobOrganizationId: string,
  jobId: string,
  name: string,
): Promise<{ personId: string; personToken: string }> {
  return await withDb(async (client) => {
    const person = (
      await client.query<{ id: string; subject_token: string }>(
        `INSERT INTO persons (name, resume)
         VALUES ($1, $2) RETURNING id, subject_token`,
        // Match-ready (material, a desired location, an intention): the
        // engine's eligibility predicate admits the person, so the employer's
        // proposal lands instead of refusing with cannot_propose.
        [
          name,
          JSON.stringify({
            schemaVersion: CANDIDATE_PROFILE_VERSION,
            basics: { name },
            work: [{ name: "Band Works", position: "Engineer", provenance: "provided" }],
            desiredLocations: ["JP-13"],
            mobility: "open_to_move",
            openToWork: true,
          }),
        ],
      )
    ).rows[0];
    if (person === undefined) throw new Error("person seed failed");
    await client.query(
      `INSERT INTO interests
         (organization_id, provenance, occurred_at, actor_token, direction, person_token, job_id, kind)
       VALUES ($1, 'provided', now() - interval '1 day', $2, 'person_to_job', $2, $3, 'interested')`,
      [jobOrganizationId, person.subject_token, jobId],
    );
    return { personId: person.id, personToken: person.subject_token };
  });
}

test("When the company reciprocates, the mutual interest band links to the chat in /messages", async ({
  page,
}) => {
  test.setTimeout(180_000);
  const suffix = randomUUID().slice(0, 8);

  // Sole-organization determinism: the staff seed
  // resolves the organization with LIMIT 1, so consent's leftover grantee org
  // (append-only records — TRUNCATE is the only reset) is swept first.
  await withDb(async (client) => {
    // The consent journey also seeds contact/material grant rows against
    // its grantee org — append-only, so they join the same reset.
    await client.query(
      "TRUNCATE consent_records, contact_share_records, material_consent_records CASCADE",
    );
    await client.query("DELETE FROM organizations WHERE name LIKE 'Consent Grantee %'");
  });

  const staffEmail = `mutual-verb-${suffix}@example.com`;
  await signInStaff(page, staffEmail, "Mutual Verb Staff");
  const { organizationId } = await personByEmail(staffEmail);
  const jobId = await seedScenePublishedJob({
    organizationId,
    title: `Mutual Verb ${suffix}`,
    description: "E2E mutual band posting.",
  });
  const met = await seedInterestedCandidate(organizationId, jobId, `Robin Hope ${suffix}`);

  // A missing band proves nothing until the rest of the page is visible.
  await page.goto(`/jobs/${jobId}/pipeline`);
  await expect(page.getByTestId("room-pipeline")).toBeVisible();
  await expect(page.getByTestId("room-mutual-band")).toHaveCount(0);

  // The overview tab's people section (product canon §3 3., D-066): the
  // person who said interested from search is on the list — told apart from
  // an engine match by the origin chip — with no proposal standing yet, and
  // the row's door opens the candidate panel over the room.
  await page.goto(`/jobs/${jobId}`);
  await expect(page.getByTestId("room-matches")).toContainText("People for this job");
  const knownRow = page.getByTestId(`room-match-${met.personId}`);
  await expect(knownRow).toBeVisible();
  await expect(page.getByTestId(`room-people-origin-${met.personId}`)).toContainText(
    "Interested from search",
  );
  await expect(page.getByTestId(`room-people-proposals-${met.personId}`)).toHaveText(
    "No proposal yet",
  );
  await expect(knownRow.getByTestId("match-score-band")).toHaveCount(0);
  await page.getByTestId(`room-match-door-${met.personId}`).click();
  await expect(page).toHaveURL(new RegExp(`/jobs/${jobId}\\?panel=${met.personId}`));
  await expect(page.getByTestId("panel-body")).toHaveAttribute("aria-busy", "false");
  // The door's value is one of the room's rows, so the counter reads a position (D-235).
  await expect(page.getByTestId("panel-position")).toHaveText(/^\d+\/\d+$/);
  // Focus must return to the link that opened the panel.
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("list-detail-panel")).toHaveCount(0);
  await expect(page).toHaveURL(new RegExp(`/jobs/${jobId}$`));
  // Waits: Radix FocusScope returns focus in the task after the panel leaves
  // the DOM, so focus sits on the body for a few milliseconds.
  await expect(page.getByTestId(`room-match-door-${met.personId}`)).toBeFocused();

  // The employer's one move, pressed where the judgment material is — the
  // candidate room's proposal picker: the person already said interested to
  // this job (the inbound arm), so the proposal completes mutual on the spot.
  await page.goto(`/candidates/${met.personId}?job=${jobId}`);
  await expect(page.getByTestId("room-propose")).toBeVisible();
  await page.getByTestId(`room-propose-check-${jobId}`).check();
  await page.getByTestId("room-propose-submit").click();
  await expect(page.getByTestId(`room-propose-mutual-${jobId}`)).toBeVisible();

  await page.getByTestId("room-propose-check-terms").check();
  await page.getByTestId("room-propose-submit").click();
  await expect(page.getByTestId("room-propose-waiting-terms")).toBeVisible();

  // The completion auto-opened the pair's empty conversation (ADR-0142): the
  // still-voiceless pair keeps its band row, and the row now carries the
  // conversation door beside the person door.
  // Mutual now: the overview list no longer carries the row — the pair moved
  // to the pipeline tab's band.
  await page.goto(`/jobs/${jobId}`);
  await expect(page.getByTestId("room-decisions")).toBeVisible();
  await expect(page.getByTestId(`room-match-${met.personId}`)).toHaveCount(0);
  await page.goto(`/jobs/${jobId}/pipeline`);
  const conversationDoor = page.getByTestId(`room-mutual-thread-${met.personToken}`);
  await expect(conversationDoor).toHaveAttribute("href", /^\/messages\/[0-9a-f-]{36}$/);

  // The door lands on the employer inbox's thread view: the opened, empty
  // conversation is already carried by the ordinary /messages surface.
  await conversationDoor.click();
  await expect(page).toHaveURL(/\/messages\/[0-9a-f-]{36}$/);
});

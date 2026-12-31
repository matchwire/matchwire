import { randomUUID } from "node:crypto";
import { expect, type Page, test } from "@playwright/test";
import { EMBEDDING_DIMENSIONS } from "@matchwire/db";
import {
  anonymousHandleOf,
  CANDIDATE_PROFILE_VERSION,
  JOB_POSTING_VERSION,
} from "@matchwire/schema";
import { seedApplicationGrant, withDb } from "../helpers/db";
import { E2E_EMBEDDING_MODEL, embeddingFor } from "../helpers/embeddings";
import { warmMatches } from "../helpers/matches";
import { personByEmail, signInBoth } from "../helpers/session";

/**
 * Follow one match from a job posting to the candidate panel and watchlist.
 * A proposal alone creates no conversation. The candidate's interest makes
 * the match mutual. Run after staff-home and keep all writes local to this
 * posting and candidate so later tests see no organization-wide changes.
 */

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

test("Staff propose a job to an anonymous match, see mutual interest and add the candidate to the watchlist", async ({
  page,
}) => {
  test.setTimeout(240_000);
  const suffix = randomUUID().slice(0, 8);
  const email = `r12-recruiter-${suffix}@example.com`;
  const chunk = `Designed and operated a search platform ${suffix}.`;

  await signInBoth(page, email, "R12 Recruiter");
  const recruiter = await personByEmail(email);
  const organizationId = recruiter.organizationId;

  // One open candidate whose stated conditions sit inside the job's frame
  // (the comparison table must show a match), with an indexed chunk so the
  // room's match band proposes them.
  const candidateName = `Walk Candidate ${suffix}`;
  const candidate = await withDb(async (client) => {
    const row = (
      await client.query<{ id: string; subject_token: string }>(
        `INSERT INTO persons (name, resume) VALUES ($1, $2) RETURNING id, subject_token`,
        [
          candidateName,
          JSON.stringify({
            schemaVersion: CANDIDATE_PROFILE_VERSION,
            basics: { name: candidateName, summary: chunk },
            openToWork: true,
            mobility: "actively_looking",
            skills: [{ name: "TypeScript", provenance: "provided" }],
            // Work experience satisfies the readiness check.
            work: [{ name: "Walk Inc.", position: "Engineer", provenance: "provided" }],
            desiredLocations: ["JP-13"],
            desiredSalaries: [{ currency: "JPY", min: 7_000_000, max: 9_000_000, unit: "YEAR" }],
            desiredEmploymentTypes: ["FULL_TIME"],
          }),
        ],
      )
    ).rows[0];
    if (row === undefined) throw new Error("candidate seed failed");
    await client.query(
      `INSERT INTO chunks (owner_type, owner_id, source, section, text, embedding, embedding_model, embedding_dims)
       VALUES ('person', $1, 'resume', 'summary', $2, $3::vector, $4, $5)`,
      [
        row.id,
        chunk,
        JSON.stringify(embeddingFor(chunk)),
        E2E_EMBEDDING_MODEL,
        EMBEDDING_DIMENSIONS,
      ],
    );
    return row;
  });
  const candidateId = candidate.id;
  // The walk's one job: the indexed description feeds the room's match band,
  // and publication makes it a FULL room (ready on publication).
  const jobTitle = `R12 job ${suffix}`;
  const jobA = await withDb(async (client) => {
    const posting = {
      schemaVersion: JOB_POSTING_VERSION,
      title: jobTitle,
      description: chunk,
      hiringOrganization: { name: "matchwire" },
      jobLocation: "JP-13",
      remote: "hybrid",
      baseSalary: { currency: "JPY", unit: "YEAR", min: 6_000_000, max: 10_000_000 },
      // Declared and matching the candidate's list: the 5th row
      // reads Match and the reading stays undemoted.
      employmentType: "FULL_TIME",
    };
    const row = (
      await client.query<{ id: string }>(
        `INSERT INTO jobs (organization_id, title, posting, published_at)
         VALUES ($1, $2, $3, now()) RETURNING id`,
        [organizationId, jobTitle, JSON.stringify(posting)],
      )
    ).rows[0];
    if (row === undefined) throw new Error("job seed failed");
    await client.query(
      `INSERT INTO chunks (owner_type, owner_id, source, section, text, embedding, embedding_model, embedding_dims)
       VALUES ('job', $1, 'job', 'description', $2, $3::vector, $4, $5)`,
      [
        row.id,
        chunk,
        JSON.stringify(embeddingFor(chunk)),
        E2E_EMBEDDING_MODEL,
        EMBEDDING_DIMENSIONS,
      ],
    );
    return row.id;
  });
  // The room's band reads the STORED ranking (ADR-0072): compute it now that
  // both sides' chunks are in — the worker's trigger does not run here. One
  // ghost (a job's chunks with no job row — what the suite's raw fixtures
  // leave behind upstream) is planted first: the warm must walk past it, not
  // trip on it.
  const ghostJobId = randomUUID();
  await withDb((client) =>
    client.query(
      `INSERT INTO chunks (owner_type, owner_id, source, section, text, embedding, embedding_model, embedding_dims)
       VALUES ('job', $1, 'job', 'description', $2, $3::vector, $4, $5)`,
      [
        ghostJobId,
        chunk,
        JSON.stringify(embeddingFor(chunk)),
        E2E_EMBEDDING_MODEL,
        EMBEDDING_DIMENSIONS,
      ],
    ),
  );
  try {
    await warmMatches();
  } finally {
    await withDb((client) =>
      client.query("DELETE FROM chunks WHERE owner_type = 'job' AND owner_id = $1", [ghostJobId]),
    );
  }
  // The walk's own pair was warmed past the ghost: the job's stored table
  // names the candidate (the order the room's band lists its rows in).
  const stored = await withDb((client) =>
    client.query(
      `SELECT 1 FROM match_rankings
       WHERE direction = 'job_to_person' AND job_id = $1 AND person_id = $2`,
      [jobA, candidateId],
    ),
  );
  expect(stored.rowCount).toBe(1);
  // The band reads the match seam's company set: the pair
  // stands because the candidate's draw put out its card — seeded as the
  // row the draw appends, drawn now, inside the seven-day window.
  await withDb((client) =>
    client.query(
      `INSERT INTO match_cards (person_id, job_id, organization_id, drawn_at, round, position)
       VALUES ($1, $2, $3, now(), 1, 0)`,
      [candidateId, jobA, organizationId],
    ),
  );
  // One TERMINAL candidacy from a second person: the room's ended lens
  // exists, so the walk can prove its open state survives the panel (AC8).
  const endedName = `Former Candidate ${suffix}`;
  await withDb(async (client) => {
    const endedPerson = (
      await client.query<{ id: string }>(
        `INSERT INTO persons (name, resume) VALUES ($1, $2) RETURNING id`,
        [
          endedName,
          JSON.stringify({ schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name: endedName } }),
        ],
      )
    ).rows[0];
    const requisition = await client.query<{ id: string }>(
      `INSERT INTO requisitions (organization_id, job_id) VALUES ($1, $2)
         ON CONFLICT (organization_id, job_id) DO UPDATE SET updated_at = now() RETURNING id`,
      [organizationId, jobA],
    );
    await client.query(
      `INSERT INTO candidacies
         (organization_id, requisition_id, person_id, state, applied_at, state_changed_at)
       VALUES ($1, $2, $3, 'withdrawn', now(), now())`,
      [organizationId, requisition.rows[0]?.id, endedPerson?.id],
    );
    await seedApplicationGrant(client, organizationId, endedPerson?.id as string);
  });

  // Use the main navigation to open the posting from the job list.
  await page.goto("/org");
  await expect(page.getByTestId("shell-header")).toHaveAttribute("data-hydrated", "true");
  await page
    .getByTestId("shell-nav")
    .getByRole("link", { name: "Job postings", exact: true })
    .click();
  await expect(page).toHaveURL(/\/jobs$/);
  await page.getByRole("link", { name: jobTitle }).click();
  await expect(page).toHaveURL(new RegExp(`/jobs/${jobA}$`));

  // The engine proposes the candidate with its one-line
  // grounds — people appear only out of matches (ADR-0134).
  await expect(page.getByTestId("room-matches")).toBeVisible();
  await expect(page.getByTestId(`room-match-${candidateId}`)).toBeVisible();
  await expect(page.getByTestId("room-matches-note")).toBeVisible();

  // Opening the panel adds `?panel=` to the job URL without navigating.
  await page.getByTestId(`room-match-door-${candidateId}`).click();
  await expect(page).toHaveURL(new RegExp(`/jobs/${jobA}\\?panel=${candidateId}`));
  await expect(page.getByTestId("list-detail-panel")).toBeVisible();
  await expect(page.getByTestId("panel-body")).toHaveAttribute("aria-busy", "false");
  // The door's value is one of the room's rows, so the counter reads a position (D-235).
  await expect(page.getByTestId("panel-position")).toHaveText(/^\d+\/\d+$/);
  // A match alone does not grant access to personal details.
  await expect(page.getByTestId("panel-title")).toHaveText(
    // copy-free: The anonymous name includes the handle derived from the candidate ID.
    `Anonymous candidate ${anonymousHandleOf(candidateId)}`,
  );
  await expect(page.getByTestId("panel-title")).not.toContainText(candidateName);
  await expect(page.getByTestId("room-match-list")).toBeVisible();
  // The verdicts come from the SAME shared predicate the fit count reads: the
  // seeded conditions sit inside the posting's frame on every stated axis.
  await expect(page.getByTestId("match-verdict-location")).toHaveText("Match");
  await expect(page.getByTestId("match-verdict-salary")).toHaveText("Match");
  await expect(page.getByTestId("match-verdict-employment")).toHaveText("Match");
  // The header band carries the same verdict words (shared label module);
  // include the item so a match on employment alone cannot satisfy the check.
  // copy-free: The summary pairs the item label with the verdict.
  await expect(page.getByTestId("panel-band")).toContainText("Location: Match");

  // Propose the job from the panel without navigating.
  await expect(page.getByTestId(`room-propose-check-${jobA}`)).toBeEnabled();
  await page.getByTestId(`room-propose-check-${jobA}`).check();
  await page.getByTestId("room-propose-submit").click();
  await expect(page.getByTestId(`room-propose-waiting-${jobA}`)).toBeVisible();
  await expect(page.getByTestId(`room-propose-check-${jobA}`)).toBeDisabled();
  await expect(page).toHaveURL(new RegExp(`/jobs/${jobA}\\?panel=${candidateId}`));
  // The proposal writes the interest row and NOTHING else: no thread is
  // opened, no message is written (ADR-0135 — the employer holds no opening
  // verb; product canon §3 4. — no message rides a proposal).
  const spine = await withDb(async (client) => ({
    interests: (
      await client.query<{ direction: string; kind: string }>(
        `SELECT direction, kind FROM interests WHERE person_token = $1 AND job_id = $2`,
        [candidate.subject_token, jobA],
      )
    ).rows,
    threads: (
      await client.query<{ n: string }>(
        "SELECT count(*) AS n FROM thread_participants WHERE person_id = $1",
        [candidateId],
      )
    ).rows[0]?.n,
  }));
  expect(spine.interests).toEqual([{ direction: "job_to_person", kind: "offered" }]);
  expect(spine.threads).toBe("0");

  // --- Esc closes the panel; the room behind is untouched. The proposal's
  // success toast is still standing: the one Escape is the panel's, and the
  // toast stays for its own time. Then open the full page from the panel.
  await expect(page.getByTestId("toast")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("list-detail-panel")).toHaveCount(0);
  await expect(page.getByTestId("toast")).toBeVisible();
  // The room behind is still re-reading after the proposal: until it has, the
  // person stands in the match list and in the waiting list at once.
  await expect(page.getByTestId(`room-match-door-${candidateId}`)).toHaveCount(1);
  await page.getByTestId(`room-match-door-${candidateId}`).click();
  await expect(page.getByTestId("panel-body")).toHaveAttribute("aria-busy", "false");
  await page.getByTestId("slide-over-expand").click();
  await expect(page).toHaveURL(new RegExp(`/candidates/${candidateId}\\?job=${jobA}`));
  await expect(page.getByTestId("room-match-list")).toBeVisible();
  await expect(page.getByTestId(`room-propose-waiting-${jobA}`)).toBeVisible();

  // --- The retired compose faces 404 — no redirect, GET and POST alike -----
  for (const path of [`/candidates/${candidateId}/scout`, `/candidates/${candidateId}/nominate`]) {
    const bare = await page.request.get(path, { maxRedirects: 0 });
    expect(bare.status(), `${path} must 404`).toBe(404);
    const posted = await page.request.post(path, { maxRedirects: 0, form: {} });
    expect(posted.status(), `${path} must 404 on POST too`).toBe(404);
  }

  // On the overview tab (D-066), the row shows how the pair formed
  // and whether the candidate has answered the proposal.
  await page.goto(`/jobs/${jobA}`);
  await expect(page.getByTestId(`room-match-${candidateId}`)).toBeVisible();
  await expect(page.getByTestId(`room-people-origin-${candidateId}`)).toContainText("Matched");
  await expect(page.getByTestId(`room-people-proposal-${candidateId}-${jobA}`)).toHaveText(
    // copy-free: The waiting status includes the seeded job title.
    `${jobTitle} — awaiting their answer`,
  );
  // The progress chip left this band: the ledger says the same fact (D-027).
  await expect(page.getByTestId(`work-state-${candidateId}`)).toHaveCount(0);

  // Mutual interest: the candidate's half of the pair (seeded by row — the
  // candidate face has its own specs) completes it, and the room's band
  // carries it.
  await withDb((client) =>
    client.query(
      `INSERT INTO interests
         (organization_id, provenance, occurred_at, actor_token, direction, person_token, job_id, kind)
       VALUES ($1, 'provided', now(), $2, 'person_to_job', $2, $3, 'interested')`,
      [organizationId, candidate.subject_token, jobA],
    ),
  );
  await page.goto(`/candidates/${candidateId}?job=${jobA}`);
  await expect(page.getByTestId(`room-propose-mutual-${jobA}`)).toBeVisible();
  await page.goto(`/jobs/${jobA}/pipeline`);
  await expect(page.getByTestId("room-mutual-band")).toBeVisible();
  await expect(page.getByTestId(`room-mutual-door-${candidate.subject_token}`)).toHaveAttribute(
    "href",
    `/jobs/${jobA}/pipeline?panel=${candidateId}`,
  );
  // The ended lens open BEFORE the panel: its state must survive the panel's
  // open/close (AC8 — the ?panel= move re-runs no loader).
  await page.getByTestId("room-ended-toggle").click();
  await expect(page.getByTestId("room-ended-toggle")).toHaveAttribute("aria-expanded", "true");
  await page.getByTestId(`room-mutual-door-${candidate.subject_token}`).click();
  await expect(page).toHaveURL(new RegExp(`/jobs/${jobA}/pipeline\\?panel=${candidateId}`));
  await expect(page.getByTestId("panel-body")).toHaveAttribute("aria-busy", "false");
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("list-detail-panel")).toHaveCount(0);
  await expect(page.getByTestId("room-ended-toggle")).toHaveAttribute("aria-expanded", "true");

  // Add this person to the watchlist and check the pool list.
  await page.goto(`/candidates/${candidateId}?job=${jobA}`);
  await page.getByTestId(`watchlist-toggle-${candidateId}`).click();
  await expect(page.getByTestId(`watchlist-toggle-${candidateId}`)).toHaveText("Remove from hand");
  await page.goto("/pools");
  await expect(page.getByTestId("pool-watchlist-row")).toContainText("People on hand");
  // Walk through the list's own door into the watchlist detail: the walk's
  // candidate is there (closed over this spec's fixture — no organization-global
  // count assertion, other suites' members may coexist).
  const watchlistId = await withDb(
    async (client) =>
      (
        await client.query<{ id: string }>(
          "SELECT id FROM talent_pools WHERE organization_id = $1 AND kind = 'watchlist'",
          [organizationId],
        )
      ).rows[0]?.id,
  );
  if (watchlistId === undefined) throw new Error("watchlist pool missing after toggle");
  await page.getByTestId(`pool-link-${watchlistId}`).click();
  await expect(page.getByTestId(`member-${candidateId}`)).toBeVisible();

  // --- 375px discipline: the walk's three main faces never scroll sideways -
  await page.setViewportSize({ width: 375, height: 812 });
  await page.goto(`/jobs/${jobA}`);
  await expect(page.getByTestId("room-matches")).toBeVisible();
  expect(await worstHorizontalOverflow(page)).toBeLessThanOrEqual(0);
  await page.goto(`/jobs/${jobA}/pipeline`);
  await expect(page.getByTestId("room-mutual-band")).toBeVisible();
  expect(await worstHorizontalOverflow(page)).toBeLessThanOrEqual(0);
  await page.goto(`/candidates/${candidateId}?job=${jobA}`);
  await expect(page.getByTestId("room-match-list")).toBeVisible();
  await expect(page.getByTestId("room-propose")).toBeVisible();
  expect(await worstHorizontalOverflow(page)).toBeLessThanOrEqual(0);
  await page.goto("/pools");
  await expect(page.getByTestId("pool-watchlist-row")).toBeVisible();
  expect(await worstHorizontalOverflow(page)).toBeLessThanOrEqual(0);
  await page.setViewportSize({ width: 1280, height: 800 });
});

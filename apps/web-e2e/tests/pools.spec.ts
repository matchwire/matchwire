import { randomUUID } from "node:crypto";
import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test } from "@playwright/test";
import {
  anonymousHandleOf,
  CANDIDATE_PROFILE_VERSION,
  WATCHLIST_POOL_NAME,
} from "@matchwire/schema";
import { seedScenePublishedJob } from "../helpers/candidate-seed";
import { surfaceCandidate, withDb } from "../helpers/db";
import { holdPosts } from "../helpers/held-posts";
import { expectHydrated } from "../helpers/hydration";
import { holdListReads } from "../helpers/list-reads";
import { watchPanelFace } from "../helpers/panel-face";
import { holdResidentReads } from "../helpers/panel-reads";
import { personByEmail, signIn, signInBoth, signOutViaShell } from "../helpers/session";
import { expectTypedValuesFold } from "../helpers/typed-value-fold";

// The tests share one e2e organization, and the first asserts an empty pool
// list. Keep their order strict in one worker.
test.describe.configure({ mode: "serial" });

interface SeedCandidate {
  name: string;
  skills?: string[];
  openToWork?: boolean;
  mobility?: string;
  desiredOfficeFrequency?: { min: string; max: string };
}

/** Seed a person with a canonical resume (no chunks — pools never search). */
async function seedCandidate(candidate: SeedCandidate): Promise<string> {
  return await withDb(async (client) => {
    const resume = {
      schemaVersion: CANDIDATE_PROFILE_VERSION,
      basics: { name: candidate.name },
      ...(candidate.skills !== undefined && {
        skills: candidate.skills.map((name) => ({ name, provenance: "provided" })),
      }),
      ...(candidate.openToWork !== undefined && { openToWork: candidate.openToWork }),
      ...(candidate.mobility !== undefined && { mobility: candidate.mobility }),
      ...(candidate.desiredOfficeFrequency !== undefined && {
        desiredOfficeFrequency: candidate.desiredOfficeFrequency,
      }),
    };
    const result = await client.query<{ id: string }>(
      `INSERT INTO persons (name, resume)
       VALUES ($1, $2) RETURNING id`,
      [candidate.name, JSON.stringify(resume)],
    );
    const id = result.rows[0]?.id;
    if (id === undefined) throw new Error("candidate seed failed");
    return id;
  });
}

async function poolIdByName(organizationId: string, name: string): Promise<string> {
  return await withDb(async (client) => {
    const result = await client.query<{ id: string }>(
      "SELECT id FROM talent_pools WHERE organization_id = $1 AND name = $2",
      [organizationId, name],
    );
    const id = result.rows[0]?.id;
    if (id === undefined) throw new Error(`pool ${name} not found`);
    return id;
  });
}

/**
 * Seed a member row directly (the one provenance, `manual`), for a candidate
 * one of the organization's jobs drew, as every pool member is.
 */
async function seedPoolMember(
  organizationId: string,
  poolId: string,
  personId: string,
): Promise<void> {
  await surfaceCandidate(organizationId, personId);
  await withDb((client) =>
    client.query(
      `INSERT INTO talent_pool_members (organization_id, pool_id, person_id, source)
       VALUES ($1, $2, $3, 'manual') ON CONFLICT DO NOTHING`,
      [organizationId, poolId, personId],
    ),
  );
}

/** No element may overflow the viewport horizontally (375px discipline). */
async function worstHorizontalOverflow(page: Page): Promise<number> {
  return await page.evaluate(() => {
    const limit = document.documentElement.offsetWidth + 1;
    const main = document.querySelector("main");
    if (main === null) return Number.POSITIVE_INFINITY;
    let worst = 0;
    for (const el of [main, ...Array.from(main.querySelectorAll("*"))]) {
      const rect = el.getBoundingClientRect();
      if (rect.right > limit) worst = Math.max(worst, rect.right - limit);
    }
    return worst;
  });
}

test("create a pool, request bulk evaluations and manage the watchlist and members", async ({
  page,
}) => {
  test.setTimeout(240_000);
  const suffix = randomUUID().slice(0, 8);
  const email = `pool-recruiter-${suffix}@example.com`;
  const poolName = `ML pool ${suffix}`;
  const skill = `TensorFlow${suffix}`;
  const jobTitle = `Pool Job ${suffix}`;

  await signInBoth(page, email, "Pool Recruiter");
  const recruiter = await personByEmail(email);
  const organizationId = recruiter.organizationId;

  const match = await seedCandidate({
    name: `Matching candidate ${suffix}`,
    skills: [skill],
    openToWork: true,
    mobility: "actively_looking",
  });
  const second = await seedCandidate({
    name: `Remote candidate ${suffix}`,
    skills: [skill],
    desiredOfficeFrequency: { min: "remote_only", max: "remote_only" },
  });
  const noMatch = await seedCandidate({
    name: `Other candidate ${suffix}`,
    skills: [`Sales${suffix}`],
  });
  // The bulk hand needs an evaluator and a job before the pool page loads.
  const evaluatorName = `Pool Evaluator ${suffix}`;
  const evaluatorId = await withDb(async (client) => {
    const result = await client.query<{ id: string }>(
      `INSERT INTO persons (name, email, resume)
       VALUES ($1, $2, $3) RETURNING id`,
      [
        evaluatorName,
        `pool-evaluator-${suffix}@example.com`,
        JSON.stringify({
          schemaVersion: CANDIDATE_PROFILE_VERSION,
          basics: { name: evaluatorName },
        }),
      ],
    );
    const id = result.rows[0]?.id;
    if (id === undefined) throw new Error("evaluator seed failed");
    await client.query(
      `INSERT INTO org_memberships (organization_id, person_id, role, onboarded_at)
       VALUES ($1, $2, 'evaluator', now()) ON CONFLICT DO NOTHING`,
      [organizationId, id],
    );
    return id;
  });
  await seedScenePublishedJob({
    organizationId,
    title: jobTitle,
    description: "E2E pool bulk-request posting.",
  });

  // The room's adds below take only candidates the organization met.
  await surfaceCandidate(organizationId, match);
  await surfaceCandidate(organizationId, noMatch);

  // Create a pool on the standalone list — the pool list's home (ADR-0134).
  await page.goto("/pools");
  await expect(page.getByTestId("pools-empty")).toBeVisible();
  await page.getByTestId("pool-create-name").fill(poolName);
  await page.getByTestId("pool-create-submit").click();
  // copy-free: the creation toast includes the seeded pool name.
  const created = page.getByTestId("toast").filter({ hasText: `Created: ${poolName}` });
  await expect(created).toBeVisible();
  await expect(page.getByTestId("pools-list")).toContainText(poolName);
  // No watchlist yet: the pinned row is an unlinked placeholder — no lying door.
  const watchlistName = "People on hand";
  await expect(page.getByTestId("pool-watchlist-row")).toContainText(watchlistName);
  await expect(page.getByTestId("pool-watchlist-empty")).toBeVisible();
  const poolId = await poolIdByName(organizationId, poolName);
  await expect(page.getByTestId(`pool-${poolId}`)).toBeVisible();
  await expect(page.getByTestId(`pool-kind-${poolId}`)).toHaveText("Talent pool");

  // --- The pool's own page: its name, an empty member list, its facts ------
  await page.getByTestId(`pool-link-${poolId}`).click();
  await expect(page.getByTestId("pool-name")).toHaveText(poolName);
  await expect(page.getByTestId("members-empty")).toBeVisible();
  await expect(page.getByTestId("pool-facts")).toBeVisible();

  // --- Seeded rows render on the pool page ---------------------------------
  await seedPoolMember(organizationId, poolId, match);
  await seedPoolMember(organizationId, poolId, second);
  await page.reload();
  await expect(page.getByTestId(`member-${match}`)).toBeVisible();
  await expect(page.getByTestId(`member-${noMatch}`)).toHaveCount(0);
  // Before any evaluation, every member is unrated.
  await expect(page.getByTestId("pool-aggregates")).toContainText(
    // copy-free: member totals reflect the seeded rows and their grades.
    "2 in all, 2 not evaluated, 0 evaluated",
  );

  // The member-list render logged the pool exposure (ADR-0072).
  const poolImpressions = await withDb(
    async (client) =>
      (
        await client.query<{ ranker_version: string }>(
          "SELECT ranker_version FROM impressions WHERE surface = 'web:talent-pool'",
        )
      ).rows,
  );
  expect(poolImpressions.length).toBeGreaterThanOrEqual(1);
  for (const row of poolImpressions) {
    expect(row.ranker_version).toBe("pool:member-recency:1");
  }

  // Select two rows and request evaluations within the bulk limit.
  await page.getByTestId(`member-select-${match}`).check();
  await page.getByTestId(`member-select-${second}`).check();
  // copy-free: the count reflects the two checked rows.
  await expect(page.getByTestId("bulk-count")).toContainText("2 selected");
  await page.getByTestId("bulk-request-toggle").click();
  await expect(page.getByTestId("request-evaluation-form")).toBeVisible();
  await expect(page.getByTestId("bulk-max-note")).toHaveText(
    // copy-free: the request limit is interpolated.
    "You can ask about up to 100 people at once.",
  );
  await page.getByTestId("request-evaluator-select").selectOption(evaluatorId);
  await page.getByTestId("request-job-select").selectOption({ label: jobTitle });
  await page.getByTestId("request-evaluation-submit").click();
  // The single writer accepts and lands on the sent tab.
  await expect(page).toHaveURL(/\/evaluation-requests\?tab=sent&requested=1$/);

  // --- Manual membership: add from the candidate room --------------------
  await page.goto(`/candidates/${noMatch}`);
  // The pair holds no grant, so the room is the anonymous card (ADR-0200):
  // the avatar seat does not exist on this arm at all (ADR-0158 — never an
  // image, never an initials chip), and the §7 mask line explains why.
  await expect(page.getByTestId("candidate-anonymous-note")).toBeVisible();
  await expect(page.getByTestId("candidate-avatar-initial")).toHaveCount(0);
  await expect(page.getByTestId("candidate-avatar-image")).toHaveCount(0);
  // One button: pressing it lists the pools, pressing a name adds to that pool.
  await page.getByTestId(`pool-add-${noMatch}`).click();
  // The room action redirects back to the SAME room URL, so a URL assertion
  // can never wait for it — await the POST response itself (commit included)
  // before navigating away, or the pool read can observe a mid-commit state.
  const addToPoolResponse = page.waitForResponse(
    (response) => response.request().method() === "POST",
  );
  await page.getByTestId(`pool-add-item-${poolId}`).click();
  await addToPoolResponse;
  await page.goto(`/pools/${poolId}`);
  await expect(page.getByTestId(`member-${noMatch}`)).toBeVisible();
  await page.getByTestId(`member-remove-${noMatch}`).click();
  await expect(page.getByTestId(`member-${noMatch}`)).toHaveCount(0);
  await expect(page.getByTestId(`member-${match}`)).toBeVisible();

  // --- 375px: the detail never scrolls horizontally ------------------------
  await page.setViewportSize({ width: 375, height: 812 });
  await expect(page.getByTestId(`member-${match}`)).toBeVisible();
  await expect(page.getByTestId(`member-pending-request-${match}`)).toContainText(evaluatorName);
  expect(await worstHorizontalOverflow(page)).toBe(0);
  await page.setViewportSize({ width: 1280, height: 800 });

  // --- Journey 4: ★ (from the candidate room) creates the watchlist lazily;
  // ★ again removes. The room is the toggle's home now (ADR-0134).
  await page.goto(`/candidates/${match}`);
  await page.getByTestId(`watchlist-toggle-${match}`).click();
  await expect(page.getByTestId(`watchlist-toggle-${match}`)).toHaveText("Remove from hand");
  await expect(page.getByTestId(`watchlist-toggle-${match}`)).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  // The standalone list shows the pinned watchlist row.
  await page.goto("/pools");
  await expect(page).toHaveURL(/\/pools$/);
  const watchlistId = await poolIdByName(organizationId, WATCHLIST_POOL_NAME);
  // The pinned row links to the watchlist page under the on-hand
  // vocabulary. The reserved Japanese database name must stay hidden in English.
  await expect(page.getByTestId("pool-watchlist-row")).toContainText("People on hand");
  await expect(page.locator("main")).not.toContainText(WATCHLIST_POOL_NAME);
  // copy-free: member totals reflect the seeded rows and their grades.
  await expect(page.getByTestId(`pool-aggregates-${watchlistId}`)).toContainText("1 in all");
  // The watchlist is immutable: no delete control on the lens row…
  await expect(page.getByTestId(`pool-delete-${watchlistId}`)).toHaveCount(0);
  await expect(page.getByTestId(`pool-delete-${poolId}`)).toBeVisible();

  // --- 375px: the lens never scrolls horizontally --------------------------
  await page.setViewportSize({ width: 375, height: 812 });
  await expect(page.getByTestId("pool-watchlist-row")).toBeVisible();
  expect(await worstHorizontalOverflow(page)).toBe(0);
  await page.setViewportSize({ width: 1280, height: 800 });

  // …and its detail page renders the same shelf.
  await page.getByTestId(`pool-link-${watchlistId}`).click();
  await expect(page.getByTestId(`member-${match}`)).toBeVisible();
  await expect(page.getByTestId("pool-facts")).toBeVisible();
  await expect(page.getByTestId("pool-name")).toHaveText("People on hand");
  await expect(page).toHaveTitle(`${watchlistName} — matchwire`);
  await expect(page.locator("main")).not.toContainText(WATCHLIST_POOL_NAME);
  // The breadcrumb walks back to the standalone list.
  await page.getByTestId("back-to-pools").click();
  await expect(page).toHaveURL(/\/pools$/);

  // ★ again (from the room) removes — the (empty) watchlist stays,
  // membership is gone.
  await page.goto(`/candidates/${match}`);
  await page.getByTestId(`watchlist-toggle-${match}`).click();
  await expect(page.getByTestId(`watchlist-toggle-${match}`)).toHaveText("Keep on hand");
  await page.goto("/pools");
  // copy-free: member totals reflect the seeded rows and their grades.
  await expect(page.getByTestId(`pool-aggregates-${watchlistId}`)).toContainText("0 in all");

  // --- Journey 5: delete the pool (members cascade) — the press arms a
  // question naming the pool and its member count (D-198); nothing goes
  // until the confirm. Cancel closes it and hands focus back to the trigger.
  await page.getByTestId(`pool-delete-${poolId}`).click();
  await expect(page.getByTestId(`pool-${poolId}`)).toBeVisible();
  await expect(page.getByTestId(`pool-delete-question-${poolId}`)).toContainText(
    // copy-free: the confirmation includes the seeded pool name.
    `This deletes “${poolName}”.`,
  );
  // The pool still holds `match` and `second` (`noMatch` came and went) —
  // the question says how many people leave it.
  await expect(page.getByTestId(`pool-delete-question-${poolId}`)).toContainText(
    // copy-free: the plural form refers to the two seeded members.
    "Its 2 members leave this pool",
  );
  // The name in the row and in the open question folds inside its box (D-311),
  // and so does the kind tag beside the name (D-317).
  await expectTypedValuesFold(page, ["pool-name", "pool-delete-question", "pool-kind"], poolId);
  await page.getByRole("button", { name: "Cancel" }).click();
  await expect(page.getByTestId(`pool-delete-question-${poolId}`)).toHaveCount(0);
  await expect(page.getByTestId(`pool-delete-${poolId}`)).toBeFocused();
  await expect(page.getByTestId(`pool-${poolId}`)).toBeVisible();
  // Arm again and confirm: the row vanishes and the toast names the pool.
  await page.getByTestId(`pool-delete-${poolId}`).click();
  await page.getByTestId(`pool-delete-confirm-${poolId}`).click();
  await expect(page.getByTestId(`pool-${poolId}`)).toHaveCount(0);
  await expect(
    // copy-free: the deletion toast includes the seeded pool name.
    page.getByTestId("toast").filter({ hasText: `Deleted: ${poolName}` }),
  ).toBeVisible();
});

/**
 * Covers quick grading (S/A/B/clear from the ONE `EVALUATION_GRADES`
 * definition), evaluated and unrated filters, detail-grade persistence with a
 * concise note, grade clearing, browse badges, and complete isolation from
 * candidate-facing surfaces.
 */
test("candidate-evaluation journey: pool quick actions → detail panel → filters → candidate sees nothing", async ({
  page,
}) => {
  test.setTimeout(180_000);
  const suffix = randomUUID().slice(0, 8);
  const email = `eval-recruiter-${suffix}@example.com`;
  const poolName = `Grading pool ${suffix}`;

  await signInBoth(page, email, "Eval Recruiter");
  const recruiter = await personByEmail(email);
  const organizationId = recruiter.organizationId;

  const ichiro = await seedCandidate({ name: `Candidate One ${suffix}` });
  const jiro = await seedCandidate({ name: `Candidate Two ${suffix}` });
  // A pool member is a candidate one of the organization's jobs drew.
  for (const personId of [ichiro, jiro]) await surfaceCandidate(organizationId, personId);

  await page.goto("/pools");
  await page.getByTestId("pool-create-name").fill(poolName);
  await page.getByTestId("pool-create-submit").click();
  // The list may already be visible (earlier journeys leave the watchlist
  // behind) — wait for THIS pool's row before touching the DB.
  await expect(page.getByTestId("pools-list")).toContainText(poolName);
  const poolId = await poolIdByName(organizationId, poolName);
  await withDb(async (client) => {
    for (const personId of [ichiro, jiro]) {
      await client.query(
        `INSERT INTO talent_pool_members (organization_id, pool_id, person_id, source)
         VALUES ($1, $2, $3, 'manual')`,
        [organizationId, poolId, personId],
      );
    }
  });

  // Quick grade increments the evaluated aggregate.
  await page.goto(`/pools/${poolId}`);
  await expect(page.getByTestId("pool-aggregates")).toContainText(
    // copy-free: member totals reflect the seeded rows and their grades.
    "2 in all, 2 not evaluated, 0 evaluated",
  );
  await page.getByTestId(`member-grade-s-${ichiro}`).click();
  await expect(page.getByTestId("pool-aggregates")).toContainText(
    // copy-free: member totals reflect the seeded rows and their grades.
    "2 in all, 1 not evaluated, 1 evaluated",
  );
  // copy-free: the label includes the saved grade code.
  await expect(page.getByTestId(`member-grade-${ichiro}`)).toHaveText("Grade: S");
  // The A grade walks the same derived button row (single definition).
  await page.getByTestId(`member-grade-a-${jiro}`).click();
  // copy-free: the label includes the saved grade code.
  await expect(page.getByTestId(`member-grade-${jiro}`)).toHaveText("Grade: A");

  // Evaluated and unrated filters partition the members.
  await page.getByTestId(`member-grade-clear-${jiro}`).click();
  await expect(page.getByTestId(`member-grade-${jiro}`)).toHaveCount(0);
  await page.getByTestId("filter-evaluated").click();
  await expect(page.getByTestId(`member-${ichiro}`)).toBeVisible();
  await expect(page.getByTestId(`member-${jiro}`)).toHaveCount(0);
  await page.getByTestId("filter-unevaluated").click();
  await expect(page.getByTestId(`member-${jiro}`)).toBeVisible();
  await expect(page.getByTestId(`member-${ichiro}`)).toHaveCount(0);
  await page.getByTestId("filter-all").click();
  await expect(page.getByTestId(`member-${ichiro}`)).toBeVisible();
  await expect(page.getByTestId(`member-${jiro}`)).toBeVisible();

  // Detail grade and note persist across reload.
  await page.goto(`/candidates/${jiro}`);
  await expect(page.getByTestId("shell-header")).toHaveAttribute("data-hydrated", "true");
  await page.getByTestId("evaluation-grade-b").check();
  await page.getByTestId("evaluation-note").fill("Schedule an initial interview soon.");
  await page.getByTestId("evaluation-save").click();
  // Wait for persistence before reloading so an in-flight POST is not interrupted.
  await expect
    .poll(async () =>
      withDb(
        async (client) =>
          (
            await client.query<{ grade: string }>(
              "SELECT grade FROM candidate_evaluations WHERE person_id = $1",
              [jiro],
            )
          ).rows[0]?.grade,
      ),
    )
    .toBe("B");
  await page.reload();
  await expect(page.getByTestId("evaluation-grade-b")).toBeChecked();
  await expect(page.getByTestId("evaluation-note")).toHaveValue(
    "Schedule an initial interview soon.",
  );

  // The pool page shows the grade badge.
  await page.goto(`/pools/${poolId}`);
  // copy-free: the label includes the saved grade code.
  await expect(page.getByTestId(`member-grade-${jiro}`)).toHaveText("Grade: B");
  await expect(page.getByTestId("pool-aggregates")).toContainText(
    // copy-free: member totals reflect the seeded rows and their grades.
    "2 in all, 0 not evaluated, 2 evaluated",
  );

  // Clearing a grade returns the member to the unrated set.
  await page.goto(`/pools/${poolId}`);
  await page.getByTestId(`member-grade-clear-${ichiro}`).click();
  await expect(page.getByTestId("pool-aggregates")).toContainText(
    // copy-free: member totals reflect the seeded rows and their grades.
    "2 in all, 1 not evaluated, 1 evaluated",
  );
  await expect(page.getByTestId(`member-grade-${ichiro}`)).toHaveCount(0);
  await page.getByTestId("filter-unevaluated").click();
  await expect(page.getByTestId(`member-${ichiro}`)).toBeVisible();

  // --- Journey 4: the candidate-side session sees NO evaluation state ------
  const candidateEmail = `eval-candidate-${suffix}@example.com`;
  await withDb(async (client) => {
    await client.query("UPDATE persons SET email = $1 WHERE id = $2", [candidateEmail, jiro]);
  });
  await signOutViaShell(page);
  await expect(page).toHaveURL(/\/signin$/);
  await signIn(page, candidateEmail, `Candidate Two ${suffix}`);
  await expect(page).toHaveURL(/\/profile$/);
  // The candidate's own surfaces render none of THEIR evaluation state: not
  // the team's note, not the grade the employer face shows, not its heading.
  const body = page.locator("body");
  // copy-free: the recruiter typed this private note.
  await expect(body).not.toContainText("Schedule an initial interview soon.");
  // copy-free: the label includes the saved grade code.
  await expect(body).not.toContainText("Grade: B");
  await expect(body).not.toContainText("Team evaluations");
  await expect(body).not.toContainText("Considering");
  // Decision surfaces also hide internal evaluation state from candidates.
  await page.goto("/decisions");
  // copy-free: the recruiter typed this private note.
  await expect(body).not.toContainText("Schedule an initial interview soon.");
  // copy-free: the label includes the saved grade code.
  await expect(body).not.toContainText("Grade: B");
});

test("work-state URL journey: filter counts → ?selected= round-trip through a filter, reload and back", async ({
  page,
}) => {
  test.setTimeout(180_000);
  const suffix = randomUUID().slice(0, 8);
  const email = `state-recruiter-${suffix}@example.com`;
  const poolName = `Status pool ${suffix}`;

  await signInBoth(page, email, "State Recruiter");
  const recruiter = await personByEmail(email);
  const organizationId = recruiter.organizationId;

  const alpha = await seedCandidate({ name: `Candidate Alpha ${suffix}` });
  const beta = await seedCandidate({ name: `Candidate Beta ${suffix}` });
  const gamma = await seedCandidate({ name: `Candidate Gamma ${suffix}` });

  await page.goto("/pools");
  await page.getByTestId("pool-create-name").fill(poolName);
  await page.getByTestId("pool-create-submit").click();
  await expect(page.getByTestId("pools-list")).toContainText(poolName);
  const poolId = await poolIdByName(organizationId, poolName);
  await withDb(async (client) => {
    for (const personId of [alpha, beta, gamma]) {
      await client.query(
        `INSERT INTO talent_pool_members (organization_id, pool_id, person_id, source)
         VALUES ($1, $2, $3, 'manual')`,
        [organizationId, poolId, personId],
      );
    }
    // One graded member so the evaluation-axis counts are non-trivial.
    await client.query(
      `INSERT INTO candidate_evaluations (organization_id, person_id, grade)
       VALUES ($1, $2, 'A')`,
      [organizationId, gamma],
    );
  });

  // --- A job to ask on, so a selection opens the band.
  await seedScenePublishedJob({
    organizationId,
    title: `State Job ${suffix}`,
    description: "E2E work-state posting.",
  });
  await page.goto(`/pools/${poolId}`);

  // Each filter shows its total in parentheses.
  // copy-free: filter count from the seeded members.
  await expect(page.getByTestId("filter-count-all")).toHaveText("(3)");
  // copy-free: filter count from the seeded members.
  await expect(page.getByTestId("filter-count-unevaluated")).toHaveText("(2)");
  // copy-free: filter count from the seeded members.
  await expect(page.getByTestId("filter-count-evaluated")).toHaveText("(1)");
  // copy-free: filter count from the seeded members.
  await expect(page.getByTestId("filter-count-considering")).toHaveText("(0)");
  // copy-free: filter count from the seeded members.
  await expect(page.getByTestId("filter-count-in_contact")).toHaveText("(0)");
  // copy-free: filter count from the seeded members.
  await expect(page.getByTestId("filter-count-decision_pending")).toHaveText("(0)");

  // --- Select 2 → the band appears with live buttons, and the URL carries
  // the selection (repeated ?selected=).
  await page.getByTestId(`member-select-${alpha}`).check();
  await page.getByTestId(`member-select-${beta}`).check();
  await expect(page.getByTestId("bulk-bar")).toBeVisible();
  await expect(page.getByTestId("bulk-hint")).toHaveCount(0);
  // copy-free: the count reflects the two checked rows.
  await expect(page.getByTestId("bulk-count")).toHaveText("2 selected");
  await expect(page.getByTestId("bulk-request-toggle")).toBeEnabled();
  await expect(page.getByTestId("bulk-clear")).toBeEnabled();
  await expect(page).toHaveURL(new RegExp(`selected=${alpha}`));
  await expect(page).toHaveURL(new RegExp(`selected=${beta}`));

  // --- A filter move keeps the selection and pushes history.
  await page.getByTestId("filter-unevaluated").click();
  await expect(page).toHaveURL(/filter=unevaluated/);
  await expect(page.getByTestId(`member-${gamma}`)).toHaveCount(0);
  await expect(page.getByTestId(`member-select-${alpha}`)).toBeChecked();
  await expect(page.getByTestId(`member-select-${beta}`)).toBeChecked();
  // copy-free: the count reflects the two checked rows.
  await expect(page.getByTestId("bulk-count")).toHaveText("2 selected");

  // --- Reload restores the same filter AND the same selection.
  await page.reload();
  await expect(page).toHaveURL(/filter=unevaluated/);
  await expect(page.getByTestId(`member-select-${alpha}`)).toBeChecked();
  await expect(page.getByTestId(`member-select-${beta}`)).toBeChecked();
  // copy-free: the count reflects the two checked rows.
  await expect(page.getByTestId("bulk-count")).toHaveText("2 selected");

  // --- Back restores the previous view and the selection it had.
  await page.goBack();
  await expect(page).not.toHaveURL(/filter=/);
  await expect(page.getByTestId(`member-${gamma}`)).toBeVisible();
  await expect(page.getByTestId(`member-select-${alpha}`)).toBeChecked();
  await expect(page.getByTestId(`member-select-${beta}`)).toBeChecked();
});

test("navigating the panel preserves scroll, selection and filters and a shared link restores the same candidate", async ({
  page,
  browser,
}) => {
  test.setTimeout(180_000);
  const suffix = randomUUID().slice(0, 8);
  const email = `panel-pool-${suffix}@example.com`;
  await signInBoth(page, email, "Panel Pool Staff");
  const staff = await personByEmail(email);

  // Three members in one pool — enough to walk, few enough to stay exact.
  const alpha = await seedCandidate({ name: `Panel Alpha ${suffix}` });
  const beta = await seedCandidate({ name: `Panel Beta ${suffix}` });
  const gamma = await seedCandidate({ name: `Panel Gamma ${suffix}` });
  // The walk opens each member's room: candidates the organization's jobs drew.
  for (const personId of [alpha, beta, gamma]) {
    await surfaceCandidate(staff.organizationId, personId);
  }
  const poolId = await withDb(async (client) => {
    const pool = await client.query<{ id: string }>(
      `INSERT INTO talent_pools (organization_id, kind, name) VALUES ($1, 'pool', $2) RETURNING id`,
      [staff.organizationId, `Panel navigation ${suffix}`],
    );
    const id = pool.rows[0]?.id;
    if (id === undefined) throw new Error("pool seed failed");
    for (const personId of [alpha, beta, gamma]) {
      await client.query(
        `INSERT INTO talent_pool_members (organization_id, pool_id, person_id, source)
         VALUES ($1, $2, $3, 'manual')`,
        [staff.organizationId, id, personId],
      );
    }
    return id;
  });

  // Filter, select two members and scroll.
  await page.goto(`/pools/${poolId}?filter=unevaluated`);
  await expect(page.getByTestId(`member-${alpha}`)).toBeVisible();
  await page.getByTestId(`member-select-${alpha}`).check();
  await page.getByTestId(`member-select-${beta}`).check();
  await expect(page).toHaveURL(new RegExp(`selected=${alpha}`));
  await page.evaluate(() => window.scrollTo(0, 120));
  const scrollBefore = await page.evaluate(() => window.scrollY);

  // Open the panel over the list. The newest member comes first,
  // so alpha, added first, is last (3/3).
  await page.getByTestId(`member-door-${alpha}`).click();
  await expect(page.getByTestId("list-detail-panel")).toBeVisible();
  await expect(page).toHaveURL(new RegExp(`panel=${alpha}`));
  await expect(page).toHaveURL(/filter=unevaluated/);
  await expect(page.getByTestId("panel-body")).toHaveAttribute("aria-busy", "false");
  // Pool members hold no grant: the panel renders the anonymous card
  // (ADR-0200) — the walk keys on stable pseudonymous handles.
  await expect(page.getByTestId("panel-title")).toHaveText(
    // copy-free: the anonymous title includes a generated handle.
    `Anonymous candidate ${anonymousHandleOf(alpha)}`,
  );
  // copy-free: position within the filtered list.
  await expect(page.getByTestId("panel-position")).toHaveText("3/3");
  await expect(page.getByTestId("panel-next")).toBeDisabled();

  // Move through the filtered rows until Previous is disabled.
  await page.getByTestId("panel-prev").click();
  await expect(page.getByTestId("panel-body")).toHaveAttribute("aria-busy", "false");
  await expect(page.getByTestId("panel-title")).toHaveText(
    // copy-free: the anonymous title includes a generated handle.
    `Anonymous candidate ${anonymousHandleOf(beta)}`,
  );
  // copy-free: position within the filtered list.
  await expect(page.getByTestId("panel-position")).toHaveText("2/3");
  await page.getByTestId("panel-prev").click();
  await expect(page.getByTestId("panel-body")).toHaveAttribute("aria-busy", "false");
  await expect(page.getByTestId("panel-title")).toHaveText(
    // copy-free: the anonymous title includes a generated handle.
    `Anonymous candidate ${anonymousHandleOf(gamma)}`,
  );
  // copy-free: position within the filtered list.
  await expect(page.getByTestId("panel-position")).toHaveText("1/3");
  await expect(page.getByTestId("panel-prev")).toBeDisabled();

  // Capture the shared URL with gamma at 1/3.
  const sharedUrl = page.url();

  // Escape restores the exact scroll, filter and selection.
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("list-detail-panel")).toHaveCount(0);
  await expect(page).not.toHaveURL(/panel=/);
  await expect(page).toHaveURL(/filter=unevaluated/);
  await expect(page).toHaveURL(new RegExp(`selected=${alpha}`));
  await expect(page).toHaveURL(new RegExp(`selected=${beta}`));
  await expect(page.getByTestId(`member-select-${alpha}`)).toBeChecked();
  await expect(page.getByTestId(`member-select-${beta}`)).toBeChecked();
  await expect(page.getByTestId(`member-select-${gamma}`)).not.toBeChecked();
  expect(await page.evaluate(() => window.scrollY)).toBe(scrollBefore);

  // A fresh context opens the same filtered list and panel.
  const context = await browser.newContext({
    locale: "en-US",
    storageState: await page.context().storageState(),
  });
  const landing = await context.newPage();
  await landing.goto(sharedUrl);
  await expect(landing.locator("html")).toHaveAttribute("lang", "en");
  await expect(landing.getByTestId("list-detail-panel")).toBeVisible();
  await expect(landing.getByTestId("panel-body")).toHaveAttribute("aria-busy", "false");
  await expect(landing.getByTestId("panel-title")).toHaveText(
    // copy-free: the anonymous title includes a generated handle.
    `Anonymous candidate ${anonymousHandleOf(gamma)}`,
  );
  // copy-free: position within the filtered list.
  await expect(landing.getByTestId("panel-position")).toHaveText("1/3");
  // The list behind carries the same filter and selection.
  await expect(landing).toHaveURL(/filter=unevaluated/);
  await expect(landing.getByTestId(`member-select-${alpha}`)).toBeChecked();
  await context.close();
});

test("closing during a watchlist refresh hides the panel before the URL changes and leaves no scrim or pending read", async ({
  page,
}) => {
  test.setTimeout(120_000);
  const suffix = randomUUID().slice(0, 8);
  const email = `panel-hand-${suffix}@example.com`;
  await signInBoth(page, email, "Panel Hand Staff");
  const staff = await personByEmail(email);
  const alpha = await seedCandidate({ name: `Watch Alpha ${suffix}` });
  const beta = await seedCandidate({ name: `Watch Beta ${suffix}` });
  // Only candidates the organization has met can be kept on hand.
  await surfaceCandidate(staff.organizationId, alpha);
  const poolId = await withDb(async (client) => {
    const pool = await client.query<{ id: string }>(
      `INSERT INTO talent_pools (organization_id, kind, name) VALUES ($1, 'pool', $2) RETURNING id`,
      [staff.organizationId, `Panel actions ${suffix}`],
    );
    const id = pool.rows[0]?.id;
    if (id === undefined) throw new Error("pool seed failed");
    for (const personId of [alpha, beta]) {
      await client.query(
        `INSERT INTO talent_pool_members (organization_id, pool_id, person_id, source)
         VALUES ($1, $2, $3, 'manual')`,
        [staff.organizationId, id, personId],
      );
    }
    return id;
  });

  // The file's later walks read the organization's pool list, and one of them
  // measures scroll against how many rows it holds: this walk takes its pool
  // back out whether it passed or not, so that list is what it was before.
  try {
    await page.goto(`/pools/${poolId}`);
    await expect(page.getByTestId(`member-${alpha}`)).toBeVisible();
    await expectHydrated(page);
    await page.getByTestId(`member-door-${alpha}`).click();
    const panel = page.getByTestId("list-detail-panel");
    await expect(panel).toBeVisible();
    await expect(page.getByTestId("panel-body")).toHaveAttribute("data-walk-warm", "true");
    // From here the list's read and the rooms' reads stay out until let go: the
    // hand's answer starts them, and the close is pressed while they are out.
    const list = await holdListReads(page, `/pools/${poolId}`);
    const releaseRooms = await holdResidentReads(page);
    const face = await watchPanelFace(page);

    await page.getByTestId(`watchlist-toggle-${alpha}`).click();
    // The answer is back and re-reading: the write did not hold the hand.
    await face.untilReadsAreOnTheirWayBack();
    const urlAtClose = page.url();
    expect(new URL(urlAtClose).searchParams.get("panel")).toBe(alpha);
    await face.mark();
    await page.getByTestId("slide-over-close").click();
    await expect(panel).toHaveCount(0);
    expect(page.url()).toBe(urlAtClose);
    expect(await list.scrims()).toBe(0);
    releaseRooms();
    list.release();

    await expect(page).not.toHaveURL(/[?&]panel=/);
    const closing = await face.landing("closed", null);
    expect(closing.faceAt).not.toBeNull();
    expect(closing.urlAt).not.toBeNull();
    expect(closing.faceAt as number).toBeLessThan(closing.urlAt as number);
    expect(closing.faceLeftAfter).toBe(false);
    await expect.poll(() => face.readsInFlight()).toBe(0);
    expect(await face.now()).toBe("closed");
    expect(await list.scrims()).toBe(0);
    // The hand itself was saved.
    const kept = await withDb(
      async (client) =>
        (
          await client.query<{ count: string }>(
            `SELECT count(*) AS count FROM talent_pool_members m
               JOIN talent_pools p ON p.id = m.pool_id
              WHERE p.organization_id = $1 AND p.kind = 'watchlist' AND m.person_id = $2`,
            [staff.organizationId, alpha],
          )
        ).rows[0]?.count,
    );
    expect(kept).toBe("1");
  } finally {
    await withDb(async (client) => {
      await client.query("DELETE FROM talent_pools WHERE id = $1", [poolId]);
    });
  }
});

interface RouterWindow {
  __reactRouterDataRouter?: {
    state: {
      navigation: { state: string };
      fetchers: Map<string, { state: string; formMethod?: string }>;
    };
  };
}

/** Resolves once the router shows what `phase` names — asked of the router, never of what is drawn. */
async function untilRouter(
  page: Page,
  phase: "write-rereading" | "move-waiting-after-the-write" | "at-rest",
): Promise<void> {
  await page.waitForFunction((wanted) => {
    const state = (window as RouterWindow).__reactRouterDataRouter?.state;
    if (state === undefined) return false;
    const writes = [...state.fetchers.values()].filter((f) => f.formMethod !== undefined);
    if (wanted === "write-rereading") return writes.some((f) => f.state === "loading");
    const writing = writes.some((f) => f.state !== "idle");
    if (wanted === "at-rest") return state.navigation.state === "idle" && !writing;
    return state.navigation.state === "loading" && !writing;
  }, phase);
}

/** A pool of `count` members for one walk, signed in as its own staff; `drop` takes it back out. */
async function seedWalkPool(page: Page, label: string, count: number) {
  const suffix = randomUUID().slice(0, 8);
  const email = `${label}-${suffix}@example.com`;
  await signInBoth(page, email, "Panel Reread Staff");
  const staff = await personByEmail(email);
  const members: string[] = [];
  for (let i = 0; i < count; i += 1) {
    members.push(await seedCandidate({ name: `Refresh ${i + 1} ${suffix}` }));
  }
  const poolId = await withDb(async (client) => {
    const pool = await client.query<{ id: string }>(
      `INSERT INTO talent_pools (organization_id, kind, name) VALUES ($1, 'pool', $2) RETURNING id`,
      [staff.organizationId, `Refresh ${suffix}`],
    );
    return pool.rows[0]?.id as string;
  });
  for (const personId of members) {
    await seedPoolMember(staff.organizationId as string, poolId, personId);
  }
  const drop = () =>
    withDb(async (client) => {
      await client.query("DELETE FROM talent_pools WHERE id = $1", [poolId]);
    });
  return { poolId, drop, staff, members };
}

/** The pool's rows in the order drawn. */
async function drawnMembers(page: Page): Promise<string[]> {
  return await page
    .getByTestId("members-list")
    .locator('[data-testid^="member-door-"]')
    .evaluateAll((doors) =>
      doors.map((door) => (door.getAttribute("data-testid") ?? "").replace("member-door-", "")),
    );
}

test("staff can inspect, select and remove members past the first 50", async ({ page }) => {
  test.setTimeout(120_000);
  const { poolId, staff, members, drop } = await seedWalkPool(page, "pool-pages", 51);
  const newest = members[50] as string;
  const oldest = members[0] as string;
  const url = `/pools/${poolId}`;
  try {
    const jobId = await seedScenePublishedJob({
      organizationId: staff.organizationId,
      title: "Pool pages job",
    });
    await page.goto(`${url}?filter=unevaluated`);
    await expectHydrated(page);
    const rows = page.getByTestId("members-list").getByRole("listitem");
    await expect(rows).toHaveCount(50);
    expect(await drawnMembers(page)).toEqual(members.slice(1).reverse());
    await page.getByTestId(`member-select-${newest}`).check();
    const next = page.getByRole("link", { name: "2", exact: true });
    await expect(next).toHaveAttribute(
      "href",
      `${url}?filter=unevaluated&page=2&selected=${newest}`,
    );
    await next.press("Enter");
    await expect(rows).toHaveCount(1);
    expect(await drawnMembers(page)).toEqual([oldest]);
    // copy-free: the page starts and ends on the 51st member.
    await expect(page.getByTestId("pagination-range")).toHaveText("51–51 of 51");
    await expect(page.getByTestId("filter-all")).toHaveAttribute(
      "href",
      `${url}?selected=${newest}`,
    );
    await page.getByTestId(`member-door-${oldest}`).click();
    await expect(page.getByTestId("panel-body")).toHaveAttribute("aria-busy", "false");
    // copy-free: the panel walks only this page.
    await expect(page.getByTestId("panel-position")).toHaveText("1/1");
    await page.goBack();
    await expect(page.getByTestId("list-detail-panel")).toBeHidden();
    await page.goBack();
    await expect(rows).toHaveCount(50);
    await expect(page.getByTestId(`member-select-${newest}`)).toBeChecked();
    await page.goForward();
    await expect(rows).toHaveCount(1);
    await page.reload();
    await expectHydrated(page);
    await page.getByTestId(`member-select-${oldest}`).check();
    await page.getByTestId("bulk-request-toggle").click();
    const form = page.getByTestId("request-evaluation-form");
    await expect(form.locator('input[name="personIds"]')).toHaveCount(2);
    await page.getByTestId("request-evaluator-select").selectOption(staff.id);
    await page.getByTestId("request-job-select").selectOption(jobId);
    await page.getByTestId("request-evaluation-submit").click();
    await expect(page).toHaveURL(/\/evaluation-requests\?tab=sent&requested=1$/);
    const sent = await withDb(async (client) =>
      client.query<{ person_id: string }>(
        "SELECT i.person_id FROM evaluation_request_items i JOIN evaluation_requests r ON r.id=i.request_id WHERE r.job_id=$1",
        [jobId],
      ),
    );
    expect(sent.rows.map((row) => row.person_id).sort()).toEqual([newest, oldest].sort());
    await page.goto(`${url}?page=2`);
    await expectHydrated(page);
    await page.getByTestId(`member-remove-${oldest}`).click();
    await expect(rows).toHaveCount(50);
    await expect(page.getByTestId("pagination-range")).toHaveCount(0);
    expect(await drawnMembers(page)).toEqual(members.slice(1).reverse());
  } finally {
    await drop();
  }
});

test("saved grades refresh after Back or opening another row before the list responds", async ({
  page,
}) => {
  test.setTimeout(120_000);
  const world = await seedWalkPool(page, "panel-reread", 3);
  try {
    await page.goto(`/pools/${world.poolId}`);
    await expect(page.getByTestId("members-list")).toBeVisible();
    await expectHydrated(page);
    const [first, second, third] = (await drawnMembers(page)) as [string, string, string];
    await page.getByTestId(`member-door-${first}`).click();
    const panel = page.getByTestId("list-detail-panel");
    await expect(panel).toBeVisible();
    await expect(page.getByTestId("panel-body")).toHaveAttribute("data-walk-warm", "true");
    // The list's read stays out from here: the save's answer starts it, and
    // "back" is pressed while it is out.
    const list = await holdListReads(page, `/pools/${world.poolId}`);
    const face = await watchPanelFace(page);
    await panel.locator('[data-testid^="evaluation-grade-b"]').check();
    await panel.locator('[data-testid^="evaluation-save"]').click();
    await untilRouter(page, "write-rereading");
    const askedAtBack = list.started();
    await page.evaluate(() => history.back());
    await expect(panel).toHaveCount(0);
    // The landing took the save's read of the list away; it is asked again.
    await expect.poll(() => list.started()).toBeGreaterThan(askedAtBack);
    list.release();
    // copy-free: the label includes the saved grade code.
    await expect(page.getByTestId(`member-grade-${first}`)).toHaveText("Grade: B");
    await untilRouter(page, "at-rest");

    // A write on the list itself, then another row's door at once.
    const again = await holdListReads(page, `/pools/${world.poolId}`);
    await page.getByTestId(`member-grade-a-${second}`).click();
    await untilRouter(page, "write-rereading");
    const askedAtDoor = again.started();
    await page.getByTestId(`member-door-${third}`).click();
    await expect(panel).toBeVisible();
    await expect.poll(() => again.started()).toBeGreaterThan(askedAtDoor);
    again.release();
    // copy-free: the label includes the saved grade code.
    await expect(page.getByTestId(`member-grade-${second}`)).toHaveText("Grade: A");
    await expect.poll(() => face.readsInFlight()).toBe(0);
  } finally {
    await world.drop();
  }
});

test("opening another row immediately after saving and closing shows the new panel before navigation and adds one history entry", async ({
  page,
}) => {
  test.setTimeout(120_000);
  const world = await seedWalkPool(page, "panel-door", 4);
  try {
    await page.goto(`/pools/${world.poolId}`);
    await expect(page.getByTestId("members-list")).toBeVisible();
    await expectHydrated(page);
    const [first, , , fourth] = (await drawnMembers(page)) as [string, string, string, string];
    await page.getByTestId(`member-door-${first}`).click();
    const panel = page.getByTestId("list-detail-panel");
    await expect(panel).toBeVisible();
    await expect(page.getByTestId("panel-body")).toHaveAttribute("data-walk-warm", "true");
    const list = await holdListReads(page, `/pools/${world.poolId}`);
    const releaseRooms = await holdResidentReads(page);
    const face = await watchPanelFace(page);
    await panel.locator('[data-testid^="evaluation-grade-b"]').check();
    await panel.locator('[data-testid^="evaluation-save"]').click();
    await face.untilReadsAreOnTheirWayBack();
    const urlAtClose = page.url();
    const entriesAtClose = await page.evaluate(() => history.length);
    await face.mark();
    await page.keyboard.press("Escape");
    await expect(panel).toHaveCount(0);

    // The door of a row the panel was not beside: drawn at the press, with
    // the close still unsent and every read still out.
    await page.getByTestId(`member-door-${fourth}`).click();
    await expect(panel).toBeVisible();
    // copy-free: position within the filtered list.
    await expect(page.getByTestId("panel-position")).toHaveText("4/4");
    expect(page.url()).toBe(urlAtClose);
    expect(await list.scrims()).toBe(0);
    // The row's own read brings its content; the list's read is still out.
    releaseRooms();
    await expect(page.getByTestId("panel-body")).toHaveAttribute("aria-busy", "false");
    expect(list.out()).toBeGreaterThan(0);
    expect(page.url()).toBe(urlAtClose);
    list.release();

    await expect(page).toHaveURL(new RegExp(`[?&]panel=${fourth}`));
    const opening = await face.landing("4/4", fourth);
    expect(opening.faceAt).not.toBeNull();
    expect(opening.urlAt).not.toBeNull();
    expect(opening.faceAt as number).toBeLessThan(opening.urlAt as number);
    expect(opening.faceLeftAfter).toBe(false);
    // copy-free: the label includes the saved grade code.
    await expect(page.getByTestId(`member-grade-${first}`)).toHaveText("Grade: B");
    await expect.poll(() => face.readsInFlight()).toBe(0);
    expect(await list.scrims()).toBe(0);
    // One move reached the router: the door's, one history step. The close
    // never went out, so "back" lands where the door was pressed.
    expect(await page.evaluate(() => history.length)).toBe(entriesAtClose + 1);
    await page.goBack();
    await expect(page).toHaveURL(urlAtClose);
  } finally {
    await world.drop();
  }
});

test("Back and Forward during a grade refresh leave the panel loaded and no read pending", async ({
  page,
}) => {
  test.setTimeout(120_000);
  const world = await seedWalkPool(page, "panel-strand", 4);
  try {
    await page.goto(`/pools/${world.poolId}`);
    await expect(page.getByTestId("members-list")).toBeVisible();
    await expectHydrated(page);
    // The row drawn second: both neighbours exist, and their reads ride along.
    const target = (await drawnMembers(page))[1] as string;
    await page.getByTestId(`member-door-${target}`).click();
    const panel = page.getByTestId("list-detail-panel");
    await expect(panel).toBeVisible();
    await expect(page.getByTestId("panel-body")).toHaveAttribute("data-walk-warm", "true");
    const list = await holdListReads(page, `/pools/${world.poolId}`);
    const releaseRooms = await holdResidentReads(page);
    const face = await watchPanelFace(page);
    await panel.locator('[data-testid^="evaluation-grade-b"]').check();
    await panel.locator('[data-testid^="evaluation-save"]').click();
    await face.untilReadsAreOnTheirWayBack();
    // "Back" takes the rooms' reads with it and waits on them; the save's own
    // read of the list then returns, and "forward" replaces the waiting move.
    await page.evaluate(() => history.back());
    list.release();
    await untilRouter(page, "move-waiting-after-the-write");
    await page.evaluate(() => history.forward());
    await untilRouter(page, "at-rest");
    releaseRooms();

    await expect.poll(() => face.readsInFlight()).toBe(0);
    await expect(panel).toBeVisible();
    await expect(page.getByTestId("panel-body")).toHaveAttribute("aria-busy", "false");
    // copy-free: the label includes the saved grade code.
    await expect(page.getByTestId(`member-grade-${target}`)).toHaveText("Grade: B");
  } finally {
    await world.drop();
  }
});

test("room actions and quick grading preserve the URL, selection and scroll position", async ({
  page,
}) => {
  test.setTimeout(180_000);
  const suffix = randomUUID().slice(0, 8);
  const email = `still-recruiter-${suffix}@example.com`;
  await signInBoth(page, email, "Still Recruiter");
  const staff = await personByEmail(email);

  const alpha = await seedCandidate({ name: `Scroll Alpha ${suffix}` });
  const beta = await seedCandidate({ name: `Scroll Beta ${suffix}` });
  const gamma = await seedCandidate({ name: `Scroll Gamma ${suffix}` });
  const delta = await seedCandidate({ name: `Scroll Delta ${suffix}` });
  const epsilon = await seedCandidate({ name: `Scroll Epsilon ${suffix}` });
  // The room's hands and the pool's quick grade take only a candidate the
  // organization met, so every seeded person is surfaced.
  for (const personId of [alpha, beta, gamma, delta, epsilon]) {
    await surfaceCandidate(staff.organizationId, personId);
  }
  // alpha stays OUT of the pool — the room's Add to pool adds them for real.
  // Four seeded rows keep the list well taller than the offset below even
  // after one graded row leaves (no scroll clamp).
  const poolName = `Scroll pool ${suffix}`;
  const poolId = await withDb(async (client) => {
    const pool = await client.query<{ id: string }>(
      `INSERT INTO talent_pools (organization_id, kind, name) VALUES ($1, 'pool', $2) RETURNING id`,
      [staff.organizationId, poolName],
    );
    const id = pool.rows[0]?.id;
    if (id === undefined) throw new Error("pool seed failed");
    for (const personId of [beta, gamma, delta, epsilon]) {
      await client.query(
        `INSERT INTO talent_pool_members (organization_id, pool_id, person_id, source)
         VALUES ($1, $2, $3, 'manual')`,
        [staff.organizationId, id, personId],
      );
    }
    return id;
  });

  // A short viewport makes both surfaces scrollable without heavyweight seeding.
  await page.setViewportSize({ width: 1280, height: 480 });

  /** Page-scoped scrim counter — a true navigation would reset it to undefined. */
  const armScrimCounter = () =>
    page.evaluate(() => {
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

  // Keep the candidate on hand and add them to a pool after scrolling.
  // The hand clicks are DOM clicks (`el.click()`) so the driver's into-view
  // scrolling can never move the baseline itself; the pool button's list
  // opens from the keyboard on a focus that does not scroll. The baseline
  // keeps the hands on screen: a list closing hands the focus back to its
  // button, and the browser brings a focused button that is off screen into
  // view — a move that is the browser's, on a button nobody could have pressed.
  await page.goto(`/candidates/${alpha}`);
  await expect(page.getByTestId(`watchlist-toggle-${alpha}`)).toBeVisible();
  await armScrimCounter();
  await page
    .getByTestId(`pool-add-${alpha}`)
    .evaluate((el) => el.scrollIntoView({ block: "center" }));
  const roomScroll = await page.evaluate(() => window.scrollY);
  expect(roomScroll).toBeGreaterThan(0);
  const roomUrl = page.url();

  await page.getByTestId(`watchlist-toggle-${alpha}`).evaluate((el) => (el as HTMLElement).click());
  await expect(page.getByTestId(`watchlist-toggle-${alpha}`)).toHaveText("Remove from hand");
  await expect(page.getByTestId(`watchlist-toggle-${alpha}`)).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  const toasts = page.getByTestId("toast");
  const alphaName = `Anonymous candidate ${anonymousHandleOf(alpha)}`;
  // copy-free: the toast includes the anonymous handle.
  const kept = toasts.filter({ hasText: `Kept on hand: ${alphaName}` });
  await expect(kept).toBeVisible();
  expect(page.url()).toBe(roomUrl);
  expect(await page.evaluate(() => window.scrollY)).toBe(roomScroll);

  await page
    .getByTestId(`pool-add-${alpha}`)
    .evaluate((el) => (el as HTMLElement).focus({ preventScroll: true }));
  await page.keyboard.press("Enter");
  await page.getByTestId(`pool-add-item-${poolId}`).evaluate((el) => (el as HTMLElement).click());
  // copy-free: the toast includes both the pool name and the anonymous handle.
  const added = toasts.filter({ hasText: `Added to ${poolName}: ${alphaName}` });
  await expect(added).toBeVisible();
  await expect
    .poll(async () =>
      withDb(async (client) => {
        const rows = await client.query(
          `SELECT 1 FROM talent_pool_members
           WHERE organization_id = $1 AND pool_id = $2 AND person_id = $3 AND source = 'manual'`,
          [staff.organizationId, poolId, alpha],
        );
        return rows.rowCount;
      }),
    )
    .toBe(1);
  await expect(page.getByTestId("pool-action-error")).toHaveCount(0);
  expect(page.url()).toBe(roomUrl);
  expect(await page.evaluate(() => window.scrollY)).toBe(roomScroll);
  expect(await page.evaluate(() => (window as { __scrimCount?: number }).__scrimCount)).toBe(0);

  // Quick grading updates the row and preserves the filter, selection,
  // URL and scroll position.
  await page.goto(`/pools/${poolId}?filter=unevaluated`);
  await expect(page.getByTestId(`member-${gamma}`)).toBeVisible();
  await page.getByTestId(`member-select-${alpha}`).check();
  await page.getByTestId(`member-select-${beta}`).check();
  await expect(page).toHaveURL(new RegExp(`selected=${alpha}`));
  await armScrimCounter();
  // A fixed offset well clear of the page end: the graded row LEAVES the
  // unevaluated view, so a bottom-of-page position could clamp when the
  // content shortens.
  await page.evaluate(() => window.scrollTo(0, 120));
  const poolScroll = await page.evaluate(() => window.scrollY);
  expect(poolScroll).toBeGreaterThan(0);
  const poolUrl = page.url();

  // A DOM click — the driver's into-view scroll must not move the baseline.
  await page.getByTestId(`member-grade-s-${gamma}`).evaluate((el) => (el as HTMLElement).click());
  // The row display updates through revalidation alone: the graded member
  // drops out of the unevaluated filter while everything else stands still.
  await expect(page.getByTestId(`member-${gamma}`)).toHaveCount(0);
  expect(page.url()).toBe(poolUrl);
  await expect(page).toHaveURL(/filter=unevaluated/);
  await expect(page.getByTestId(`member-select-${alpha}`)).toBeChecked();
  await expect(page.getByTestId(`member-select-${beta}`)).toBeChecked();
  // copy-free: the count reflects the two checked rows.
  await expect(page.getByTestId("bulk-count")).toHaveText("2 selected");
  expect(await page.evaluate(() => window.scrollY)).toBe(poolScroll);
  expect(await page.evaluate(() => (window as { __scrimCount?: number }).__scrimCount)).toBe(0);
});

test("creating and deleting pools preserve the URL and scroll position", async ({ page }) => {
  test.setTimeout(180_000);
  const suffix = randomUUID().slice(0, 8);
  const email = `pool-still-${suffix}@example.com`;
  const poolName = `Stable pool ${suffix}`;

  await signInBoth(page, email, "Still Recruiter");
  const recruiter = await personByEmail(email);
  const organizationId = recruiter.organizationId;

  // Sort these rows after the target so deletion cannot clamp the scroll offset.
  await withDb(async (client) => {
    for (const name of ["Trailing One", "Trailing Two", "Trailing Three", "Trailing Four"]) {
      await client.query(
        "INSERT INTO talent_pools (organization_id, kind, name) VALUES ($1, 'pool', $2)",
        [organizationId, `${name} ${suffix}`],
      );
    }
  });

  /** Page-scoped scrim counter — a true navigation would reset it to undefined. */
  const armScrimCounter = () =>
    page.evaluate(() => {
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

  // A short viewport makes the list scrollable without heavyweight seeding.
  await page.setViewportSize({ width: 1280, height: 480 });
  await page.goto("/pools");
  await expect(page.getByTestId("pools-list")).toContainText(`Trailing Four ${suffix}`);
  // The field must hear the fill's focus to keep it through the send below.
  await expectHydrated(page);
  // Fill BEFORE the scroll baseline (fill may actuate-scroll); the clicks
  // below are DOM clicks so the driver's into-view scrolling never moves it.
  await page.getByTestId("pool-create-name").fill(poolName);
  await armScrimCounter();
  // A fixed offset well clear of the page end — deletion shortens the list,
  // so a bottom-of-page position could clamp.
  await page.evaluate(() => window.scrollTo(0, 120));
  const baseline = await page.evaluate(() => window.scrollY);
  expect(baseline).toBeGreaterThan(0);
  const listUrl = page.url();

  // Creation shows a row without moving the URL or scroll position.
  await page.getByTestId("pool-create-submit").evaluate((el) => (el as HTMLElement).click());
  await expect(page.getByTestId("pools-list")).toContainText(poolName);
  expect(page.url()).toBe(listUrl);
  expect(await page.evaluate(() => window.scrollY)).toBe(baseline);
  // Success blanks the create form in place.
  await expect(page.getByTestId("pool-create-name")).toHaveValue("");

  await expect(page.getByTestId("pool-create-name")).toBeFocused();
  const poolId = await poolIdByName(organizationId, poolName);
  await page.getByTestId(`pool-delete-${poolId}`).evaluate((el) => {
    (el as HTMLElement).focus({ preventScroll: true });
    (el as HTMLElement).click();
  });
  await expect(page.getByTestId(`pool-delete-question-${poolId}`)).toBeVisible();
  await expect(
    page.getByTestId(`pool-${poolId}`).locator("[data-confirm-cancel='true']"),
  ).toBeFocused();
  const deleteBaseline = await page.evaluate(() => window.scrollY);
  await page
    .getByTestId(`pool-delete-confirm-${poolId}`)
    .evaluate((el) => (el as HTMLElement).click());
  await expect(page.getByTestId(`pool-${poolId}`)).toHaveCount(0);
  expect(page.url()).toBe(listUrl);
  expect(await page.evaluate(() => window.scrollY)).toBe(deleteBaseline);
  expect(await page.evaluate(() => (window as { __scrimCount?: number }).__scrimCount)).toBe(0);
});

test("Enter retains focus while submitting, ignores repeated keys and preserves the name on failure", async ({
  page,
}) => {
  test.setTimeout(180_000);
  const suffix = randomUUID().slice(0, 8);
  const email = `pool-enter-${suffix}@example.com`;
  await signInBoth(page, email, "Enter Recruiter");
  const { organizationId } = await personByEmail(email);
  const poolsNamed = async (name: string): Promise<number> =>
    await withDb(async (client) => {
      const result = await client.query<{ n: number }>(
        "SELECT count(*)::int AS n FROM talent_pools WHERE organization_id = $1 AND name = $2",
        [organizationId, name],
      );
      return result.rows[0]?.n ?? -1;
    });

  await page.goto("/pools");
  await expectHydrated(page);
  const name = page.getByTestId("pool-create-name");
  const job = page.getByTestId("pool-create-job");

  // Hold the request and check that the field keeps focus.
  const first = `Enter pool ${suffix}`;
  await name.fill(first);
  const held = await holdPosts(page, "**/pools.data*");
  await name.press("Enter");
  await expect(name).toHaveAttribute("aria-disabled", "true");
  await expect(name).toBeFocused();
  await expect(name).toHaveAttribute("readonly", "");
  await expect(name).not.toHaveAttribute("disabled");
  // The field that did not hold the focus is the native `disabled`.
  await expect(job).toBeDisabled();
  await expect(job).not.toHaveAttribute("aria-disabled");
  // Nothing typed meanwhile reaches the field or the form.
  await page.keyboard.type("zz");
  await page.keyboard.press("Enter");
  await expect(name).toHaveValue(first);
  const heldAxe = await new AxeBuilder({ page })
    .include('[data-testid="pool-create-form"]')
    .withRules(["label", "aria-valid-attr", "aria-valid-attr-value", "aria-allowed-attr"])
    .analyze();
  expect(heldAxe.violations).toEqual([]);
  expect(held.count()).toBe(1);
  await held.release();
  await expect(page.getByTestId("pools-list")).toContainText(first);
  await expect(name).not.toHaveAttribute("aria-disabled");
  await expect(name).toBeEnabled();
  await expect(name).toBeFocused();
  await expect(name).toHaveValue("");
  expect(await poolsNamed(first)).toBe(1);

  // Holding Enter creates one pool with one POST.
  const second = `Repeated Enter pool ${suffix}`;
  let posts = 0;
  const countPost = (request: { method: () => string; url: () => string }) => {
    if (request.method() === "POST" && request.url().includes("/pools.data")) posts += 1;
  };
  page.on("request", countPost);
  await name.fill(second);
  const until = Date.now() + 2400;
  await page.keyboard.down("Enter");
  while (Date.now() < until) {
    await page.waitForTimeout(30);
    await page.keyboard.down("Enter");
  }
  await page.keyboard.up("Enter");
  await expect(page.getByTestId("pools-list")).toContainText(second);
  page.off("request", countPost);
  expect(posts).toBe(1);
  expect(await poolsNamed(second)).toBe(1);
  await expect(name).toBeFocused();

  // A failed request shows a banner and keeps the typed name and focus.
  const third = `Interrupted pool ${suffix}`;
  await page.route("**/pools.data*", async (route) => {
    if (route.request().method() === "POST") await route.abort("connectionrefused");
    else await route.continue();
  });
  await name.fill(third);
  await name.press("Enter");
  await expect(page.getByTestId("send-failed")).toBeVisible();
  await expect(name).toHaveValue(third);
  await expect(name).toBeEnabled();
  await expect(name).toBeFocused();
  expect(await poolsNamed(third)).toBe(0);
});

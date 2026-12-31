import { expect, type Locator, test } from "@playwright/test";
import { withDb } from "../helpers/db";
import { holdPageClock, MATCH_BEAT_MS, walkLostPageRereads } from "../helpers/page-reread-failed";
import { walkCutPanelRead } from "../helpers/panel-read-failed";
import { personByEmail, signIn } from "../helpers/session";
import { JOB_POSTING_VERSION } from "@matchwire/schema";
import enCommon from "../../web/app/locales/en/common.json" with { type: "json" };

async function seedMatchedJobs(
  personId: string,
  count: number,
): Promise<{ organizationId: string; jobId: string }[]> {
  return await withDb(async (client) => {
    await client.query(
      `UPDATE persons
          SET resume = resume || $2::jsonb
        WHERE id = $1`,
      [
        personId,
        JSON.stringify({
          work: [{ name: "Current Employer", position: "SRE" }],
          desiredLocations: ["JP-13"],
          desiredSalaries: [{ currency: "JPY", min: 6_000_000, unit: "YEAR" }],
          mobility: "actively_looking",
        }),
      ],
    );
    const person = (
      await client.query<{ subject_token: string }>(
        "SELECT subject_token FROM persons WHERE id = $1",
        [personId],
      )
    ).rows[0];
    if (person === undefined) throw new Error("person missing");
    const pairs: { organizationId: string; jobId: string }[] = [];
    for (let index = 0; index < count; index += 1) {
      const organization = (
        await client.query<{ id: string }>(
          "INSERT INTO organizations (name) VALUES ($1) RETURNING id",
          [`Match Company ${String(index).padStart(2, "0")}`],
        )
      ).rows[0];
      if (organization === undefined) throw new Error("organization seed failed");
      const title = `Job ${String(index).padStart(2, "0")}`;
      const job = (
        await client.query<{ id: string }>(
          `INSERT INTO jobs (organization_id, title, posting, published_at)
             VALUES ($1, $2, $3, now()) RETURNING id`,
          [
            organization.id,
            title,
            JSON.stringify({
              schemaVersion: JOB_POSTING_VERSION,
              title,
              description: `Join us for ${title}.`,
              hiringOrganization: { name: `Match Company ${index}` },
              jobLocation: "JP-13",
              baseSalary: { currency: "JPY", min: 7_000_000, max: 9_000_000, unit: "YEAR" },
              remote: "hybrid",
            }),
          ],
        )
      ).rows[0];
      if (job === undefined) throw new Error("job seed failed");
      await client.query(
        `INSERT INTO agent_activity_events
           (organization_id, provenance, occurred_at, person_token, kind, job_id)
         VALUES ($1, 'inferred', now() - ($4::int * interval '1 minute'), $2, 'frame_matched', $3)`,
        [organization.id, person.subject_token, job.id, count - index],
      );
      pairs.push({ organizationId: organization.id, jobId: job.id });
    }
    return pairs;
  });
}

/** Mark the person's remaining open cards for these jobs as passed. */
async function answerMatchCards(personId: string, jobIds: readonly string[]): Promise<void> {
  await withDb(async (client) => {
    await client.query(
      `UPDATE match_cards SET answered_at = now(), answer = 'passed'
        WHERE person_id = $1 AND job_id = ANY($2::uuid[]) AND answered_at IS NULL AND released_at IS NULL`,
      [personId, jobIds],
    );
  });
}

test("Answer a batch of twenty matched jobs before the next five appear", async ({ page }) => {
  test.setTimeout(120_000);
  const email = await signIn(page);
  const person = await personByEmail(email);
  const pairs = await seedMatchedJobs(person.id, 25);

  // Home: the section stands after the company-addressed kinds, with its
  // count, three cards, and the door to its own tab.
  await page.goto("/");
  const section = page.getByTestId("home-kind-match");
  await expect(section).toBeVisible();
  await expect(page.getByTestId("home-kind-count-match")).toHaveText("20");
  await expect(
    section.locator('[data-testid^="decision-card-match-"][data-testid$="-fit"]'),
  ).toHaveCount(3);
  // copy-free: The link counts the matches outside the home preview.
  await expect(page.getByTestId("home-kind-more-match")).toHaveText("17 more — see all");
  // copy-free: The link includes the size of the batch.
  await expect(page.getByTestId("home-see-all")).toHaveText("See all (20)");
  await expect(page.getByTestId("decision-kind-chip")).toHaveCount(0);

  // The tab: twenty of the twenty-five, ten per page, the fit chips on the card.
  await page.getByTestId("home-kind-more-match").click();
  await expect(page).toHaveURL(
    (url) => url.pathname === "/decisions" && url.search === "?tab=match",
  );
  await expect(page.getByTestId("decisions-tab-match")).toHaveAttribute("aria-selected", "true");
  await expect(page.getByTestId("decisions-tab-match")).toContainText("20");
  // copy-free: The range includes both endpoints and the total.
  await expect(page.getByTestId("pagination-range")).toHaveText("1–10 of 20");
  await expect(
    page.getByTestId("decisions-queue").locator('[data-testid$="-fit-salary"]').first(),
  ).toHaveAttribute("data-fit", "fit");
  await expect(page.getByTestId("decision-match-interest")).toHaveCount(10);
  await expect(page.getByTestId("decision-match-pass")).toHaveCount(10);

  // Which twenty stand: read the rows, then answer one — nineteen, nothing moves up.
  const standing = await withDb(async (client) =>
    (
      await client.query<{ job_id: string }>(
        "SELECT job_id FROM match_cards WHERE person_id = $1 AND answered_at IS NULL ORDER BY position",
        [person.id],
      )
    ).rows.map((row) => row.job_id),
  );
  expect(standing).toHaveLength(20);
  await answerMatchCards(person.id, standing.slice(0, 1));
  await page.reload();
  // copy-free: Nineteen cards remain after the first answer.
  await expect(page.getByTestId("decisions-tab-match")).toContainText("19");
  // copy-free: The range includes both endpoints and the total.
  await expect(page.getByTestId("pagination-range")).toHaveText("1–10 of 19");
  await expect(page.getByTestId("decisions-match-round-note")).toHaveCount(0);

  // The last answer of the round: the next five under the line.
  await answerMatchCards(person.id, standing.slice(1));
  await page.reload();
  await expect(page.getByTestId("decisions-match-round-note")).toHaveText(
    // copy-free: The notice includes the sizes of both batches.
    "You answered 20. Here are the next 5.",
  );
  await expect(page.getByTestId("decisions-tab-match")).toContainText("5");
  // copy-free: The range includes both endpoints and the total.
  await expect(page.getByTestId("pagination-range")).toHaveText("1–5 of 5");
  const nextRound = await withDb(async (client) =>
    (
      await client.query<{ job_id: string }>(
        "SELECT job_id FROM match_cards WHERE person_id = $1 AND answered_at IS NULL",
        [person.id],
      )
    ).rows.map((row) => row.job_id),
  );
  expect(nextRound.sort()).toEqual(
    pairs
      .map((pair) => pair.jobId)
      .filter((jobId) => !standing.includes(jobId))
      .sort(),
  );
  // The line is gone on the next navigation.
  await page.goto("/decisions?tab=match");
  await expect(page.getByTestId("decisions-match-round-note")).toHaveCount(0);
});

test("Save privately, send interest with a note, pass and undo from matched jobs", async ({
  page,
}) => {
  test.setTimeout(150_000);
  const email = await signIn(page);
  const person = await personByEmail(email);
  const [first, second] = await seedMatchedJobs(person.id, 2);
  if (first === undefined || second === undefined) throw new Error("fixture");

  await page.goto("/decisions?tab=match");
  await expect(page.getByTestId("decisions-tab-match")).toContainText("2");
  const card = page.getByTestId(`decision-card-match-${first.jobId}`);
  await expect(card).toBeVisible();
  // The face: the box (empty — no draft prepared in the e2e world), the
  // hands, the door, and the star off.
  const noteBox = card.getByTestId(`decision-card-match-${first.jobId}-note`);
  await expect(noteBox).toHaveValue("");
  const star = card.getByTestId(`decision-card-match-${first.jobId}-star`);
  await expect(star).toHaveAttribute("data-saved", "false");
  await expect(star).toHaveText("Save");

  // The star: the private mark, on the card and on the job page alike.
  await star.click();
  await expect(page.getByTestId("toast").filter({ hasText: "Saved to your list" })).toBeVisible();
  await expect(star).toHaveAttribute("data-saved", "true");
  await expect(star).toHaveText("Unsave");

  // Express interest with a note: the card folds, the count drops, the toast offers undo.
  await card
    .getByTestId(`decision-card-match-${first.jobId}-note`)
    .fill("I am interested in your infrastructure upgrade.");
  await card.getByTestId("decision-match-interest").click();
  const interestedToast = page
    .getByTestId("toast")
    // copy-free: The message includes the seeded company name.
    .filter({ hasText: "Told them you're interested: Match Company 00" });
  await expect(interestedToast).toBeVisible();
  await expect(card).toHaveCount(0);
  await expect(page.getByTestId("decisions-tab-match")).toContainText("1");
  const noteRow = await withDb(
    async (client) =>
      (
        await client.query<{ kind: string; note: string | null }>(
          `SELECT i.kind, i.note FROM interests i JOIN persons p ON p.subject_token = i.person_token
          WHERE i.job_id = $1 AND p.id = $2 AND i.kind = 'interested'`,
          [first.jobId, person.id],
        )
      ).rows,
  );
  expect(noteRow).toEqual([
    { kind: "interested", note: "I am interested in your infrastructure upgrade." },
  ]);

  // The undo: withdrawn appended, the card back in its place, the count back.
  await interestedToast.getByTestId("toast-action").click();
  await expect(page.getByTestId("toast").filter({ hasText: "Undone." })).toBeVisible();
  await expect(page.getByTestId(`decision-card-match-${first.jobId}`)).toBeVisible();
  await expect(page.getByTestId("decisions-tab-match")).toContainText("2");

  // Pass: folds, nothing in the history, undo brings it back.
  await page
    .getByTestId(`decision-card-match-${second.jobId}`)
    .getByTestId("decision-match-pass")
    .click();
  const passedToast = page
    .getByTestId("toast")
    // copy-free: The message includes the seeded company name.
    .filter({ hasText: "Passed: Match Company 01" });
  await expect(passedToast).toBeVisible();
  await expect(page.getByTestId(`decision-card-match-${second.jobId}`)).toHaveCount(0);
  await expect(page.getByTestId("decisions-tab-match")).toContainText("1");
  // copy-free: The company name comes from seedMatchedJobs.
  await expect(page.getByTestId("decisions-rail")).not.toContainText("Match Company 01");
  await passedToast.getByTestId("toast-action").click();
  await expect(page.getByTestId(`decision-card-match-${second.jobId}`)).toBeVisible();
  await expect(page.getByTestId("decisions-tab-match")).toContainText("2");

  // The job page reads the same pair: the chip, the amber hand, the pass; the
  // interest sent here folds the card on the next read of the tab.
  await page.goto(`/search/${first.jobId}`);
  await expect(page.getByTestId("posting-match-chip")).toHaveText("Matched job");
  await expect(page.getByTestId("verb-pass-match")).toBeVisible();
  await expect(page.getByTestId("job-star")).toHaveAttribute("data-saved", "true");
  await page.getByTestId("posting-note").fill("A note from the job posting.");
  await page.getByTestId("verb-interested").click();
  await expect(page.getByTestId("toast").filter({ hasText: "Shared your interest" })).toBeVisible();
  // copy-free: This is the note typed on the job page.
  await expect(page.getByTestId("my-note")).toContainText("A note from the job posting.");
  await expect(page.getByTestId("my-verb")).toHaveText("Interested");
  await expect(page.getByTestId("posting-match-chip")).toHaveCount(0);
  await page.goto("/decisions?tab=match");
  await expect(page.getByTestId(`decision-card-match-${first.jobId}`)).toHaveCount(0);
  await expect(page.getByTestId("decisions-tab-match")).toContainText("1");
  // The history carries the interest's own words, never the pass.
  await page.goto("/decisions?tab=log");
  // copy-free: The message includes the seeded company name.
  await expect(page.getByTestId("decisions-log")).toContainText(
    "Told Match Company 00 you're interested",
  );
  // copy-free: The company name comes from seedMatchedJobs.
  await expect(page.getByTestId("decisions-log")).not.toContainText("Match Company 01");
});

test("Open a job from Home or Decisions and return from the full posting to its panel", async ({
  page,
}) => {
  test.setTimeout(120_000);
  const email = await signIn(page);
  const person = await personByEmail(email);
  const pairs = await seedMatchedJobs(person.id, 2);
  const titleOf = (jobId: string) =>
    `Job ${String(pairs.findIndex((pair) => pair.jobId === jobId)).padStart(2, "0")}`;
  const jobIdOfCard = async (card: import("@playwright/test").Locator) =>
    ((await card.getAttribute("data-testid")) ?? "").slice("decision-card-match-".length);
  const panel = page.getByTestId("list-detail-panel");

  // --- The tab: the panel over the page, the walk, expand, back, Escape. ---
  await page.goto("/decisions?tab=match");
  const queueCards = page
    .getByTestId("decisions-queue")
    .locator('article[data-testid^="decision-card-match-"]');
  await expect(queueCards).toHaveCount(2);
  const first = await jobIdOfCard(queueCards.nth(0));
  const second = await jobIdOfCard(queueCards.nth(1));
  await queueCards.nth(0).getByTestId("decision-detail-link").click();
  await expect(panel).toBeVisible();
  await expect(page.getByTestId("panel-body")).toHaveAttribute("aria-busy", "false");
  await expect(page.getByTestId("panel-title")).toHaveText(titleOf(first));
  await expect(panel.getByTestId("posting-description")).toBeVisible();
  // No hands in the panel: the card beneath keeps them.
  await expect(panel.getByTestId("decision-match-interest")).toHaveCount(0);
  await expect(panel.getByTestId("decision-match-pass")).toHaveCount(0);
  await expect(page).toHaveURL(
    (url) =>
      url.pathname === "/decisions" &&
      url.searchParams.get("panel") === `match:${first}` &&
      url.searchParams.get("tab") === "match",
  );
  // copy-free: Position of the first card in the seeded list.
  await expect(page.getByTestId("panel-position")).toHaveText("1/2");
  await page.getByTestId("panel-next").click();
  await expect(page.getByTestId("panel-title")).toHaveText(titleOf(second));
  await expect(page).toHaveURL(
    (url) => url.pathname === "/decisions" && url.searchParams.get("panel") === `match:${second}`,
  );
  await expect(page.getByTestId("slide-over-expand")).toHaveAttribute("href", `/search/${second}`);
  await page.getByTestId("slide-over-expand").click();
  await expect(page).toHaveURL((url) => url.pathname === `/search/${second}` && url.search === "");
  await expect(page.getByTestId("posting-title")).toHaveText(titleOf(second));
  await page.goBack();
  await expect(page).toHaveURL((url) => url.pathname === "/decisions");
  await expect(panel).toBeVisible();
  await expect(page.getByTestId("panel-body")).toHaveAttribute("aria-busy", "false");
  await page.keyboard.press("Escape");
  await expect(panel).toHaveCount(0);
  await expect(page).toHaveURL(
    (url) => url.searchParams.get("panel") === null && url.searchParams.get("tab") === "match",
  );

  // --- The home: the same panel over the home itself. ---
  await page.goto("/");
  const homeCards = page
    .getByTestId("home-kind-match")
    .locator('article[data-testid^="decision-card-match-"]');
  await expect(homeCards).toHaveCount(2);
  const homeFirst = await jobIdOfCard(homeCards.nth(0));
  await homeCards.nth(0).getByTestId("decision-detail-link").click();
  await expect(panel).toBeVisible();
  await expect(page.getByTestId("panel-body")).toHaveAttribute("aria-busy", "false");
  await expect(page.getByTestId("panel-title")).toHaveText(titleOf(homeFirst));
  await expect(panel.getByTestId("posting-description")).toBeVisible();
  await expect(page).toHaveURL(
    (url) => url.pathname === "/" && url.searchParams.get("panel") === `match:${homeFirst}`,
  );
  await page.getByTestId("slide-over-expand").click();
  await expect(page).toHaveURL((url) => url.pathname === `/search/${homeFirst}`);
  await page.goBack();
  await expect(page).toHaveURL((url) => url.pathname === "/");
  await expect(panel).toBeVisible();
  await expect(page.getByTestId("panel-body")).toHaveAttribute("aria-busy", "false");
  await page.getByTestId("slide-over-close").click();
  await expect(panel).toHaveCount(0);
  await expect(page).toHaveURL((url) => url.pathname === "/" && url.search === "");
  await expect(page.getByTestId("home-decisions")).toBeVisible();
  await expect(page.getByTestId(`decision-card-match-${homeFirst}`)).toBeVisible();
});

test("Retry a failed job panel read without losing the home cards", async ({ page }) => {
  test.setTimeout(120_000);
  const email = await signIn(page);
  const person = await personByEmail(email);
  const pairs = await seedMatchedJobs(person.id, 2);
  const titleOf = (jobId: string) =>
    `Job ${String(pairs.findIndex((pair) => pair.jobId === jobId)).padStart(2, "0")}`;

  await page.goto("/");
  const homeCards = page
    .getByTestId("home-kind-match")
    .locator('article[data-testid^="decision-card-match-"]');
  await expect(homeCards).toHaveCount(2);
  const target = ((await homeCards.nth(0).getAttribute("data-testid")) ?? "").slice(
    "decision-card-match-".length,
  );
  const panel = page.getByTestId("list-detail-panel");
  await walkCutPanelRead(page, {
    errors: enCommon.error,
    readPath: `/search/${target}.data`,
    kindName: "Matched jobs",
    open: () => homeCards.nth(0).getByTestId("decision-detail-link").click(),
    listKept: async () => {
      await expect(homeCards).toHaveCount(2);
      await expect(page).toHaveURL(
        (url) => url.pathname === "/" && url.searchParams.get("panel") === `match:${target}`,
      );
    },
    contentShown: async () => {
      await expect(page.getByTestId("panel-title")).toHaveText(titleOf(target));
      await expect(panel.getByTestId("posting-description")).toBeVisible();
    },
  });
});

test("Keep the draft through missed refreshes until the next one removes the declined match", async ({
  page,
}) => {
  test.setTimeout(240_000);
  const email = await signIn(page);
  const person = await personByEmail(email);
  const pairs = await seedMatchedJobs(person.id, 3);
  const decline = async (pair: { organizationId: string; jobId: string }) => {
    await withDb(async (client) => {
      await client.query(
        `INSERT INTO match_declines (organization_id, person_id, job_id, kind, note)
           VALUES ($1, $2, $3, 'company_unfit', 'Internal reason')`,
        [pair.organizationId, person.id, pair.jobId],
      );
    });
  };
  /** The job of the card at `index` in `cards`, and the seeded pairs that are not that card. */
  const split = async (cards: Locator, index: number) => {
    const jobId = ((await cards.nth(index).getAttribute("data-testid")) ?? "").slice(
      "decision-card-match-".length,
    );
    return { jobId, others: pairs.filter((pair) => pair.jobId !== jobId) };
  };
  const draft = "Your infrastructure upgrade";
  await holdPageClock(page);

  // AC4 — the match tab: that one read is cut off, everything else arrives.
  await page.goto("/decisions?tab=match");
  const tabCards = page
    .getByTestId("decisions-queue")
    .locator('article[data-testid^="decision-card-match-"]');
  await expect(tabCards).toHaveCount(3);
  const onTab = await split(tabCards, 0);
  const tabNote = page.getByTestId(`decision-card-match-${onTab.jobId}-note`);
  await tabNote.fill(draft);
  const leftTab = onTab.others[0];
  if (leftTab === undefined) throw new Error("fixture");
  await walkLostPageRereads(page, {
    errors: enCommon.error,
    beatMs: MATCH_BEAT_MS,
    readPath: "/decisions.data",
    readsPerBeat: 1,
    cut: "read",
    kept: async () => {
      await expect(tabCards).toHaveCount(3);
      await expect(tabNote).toHaveValue(draft);
      await expect(page.getByTestId("decisions-tab-match")).toContainText("3");
    },
    change: () => decline(leftTab),
    refreshed: async () => {
      await expect(page.getByTestId(`decision-card-match-${leftTab.jobId}`)).toHaveCount(0);
      await expect(page.getByTestId("decisions-tab-match")).toContainText("2");
      await expect(tabNote).toHaveValue(draft);
    },
  });

  // AC4/AC5 — the home, with the browser offline: nothing is intercepted.
  await page.goto("/");
  const homeCards = page
    .getByTestId("home-kind-match")
    .locator('article[data-testid^="decision-card-match-"]');
  await expect(homeCards).toHaveCount(2);
  const onHome = await split(homeCards, 0);
  const homeNote = page.getByTestId(`decision-card-match-${onHome.jobId}-note`);
  await homeNote.fill(draft);
  const leftHome = onHome.others.find((pair) => pair.jobId !== leftTab.jobId);
  if (leftHome === undefined) throw new Error("fixture");
  await walkLostPageRereads(page, {
    errors: enCommon.error,
    beatMs: MATCH_BEAT_MS,
    readPath: "/_.data",
    readsPerBeat: 1,
    cut: "line",
    kept: async () => {
      await expect(homeCards).toHaveCount(2);
      await expect(homeNote).toHaveValue(draft);
      await expect(page.getByTestId("home-kind-count-match")).toHaveText("2");
    },
    change: () => decline(leftHome),
    refreshed: async () => {
      await expect(page.getByTestId(`decision-card-match-${leftHome.jobId}`)).toHaveCount(0);
      await expect(page.getByTestId("home-kind-count-match")).toHaveText("1");
      await expect(homeNote).toHaveValue(draft);
    },
  });
});

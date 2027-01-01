import { randomUUID } from "node:crypto";
import { expect, type Page, test } from "@playwright/test";
import { EMBEDDING_DIMENSIONS } from "@matchwire/db";
import { scenePersonByEmail } from "../helpers/candidate-seed";
import { withDb } from "../helpers/db";
import { E2E_EMBEDDING_MODEL, embeddingFor } from "../helpers/embeddings";
import { expectHydrated } from "../helpers/hydration";
import { rebuildJobSkillVocabulary } from "../helpers/job-skill-terms";
import { personByEmail, signIn } from "../helpers/session";
import { expectTypedValuesFold } from "../helpers/typed-value-fold";
import {
  delayTabReads,
  expectNoPendingUnderBudget,
  installTabMoveObservers,
  readTabMoveCounts,
  resetTabMoveCounts,
  undelayTabReads,
} from "../helpers/tab-moves";
import { JOB_POSTING_VERSION } from "@matchwire/schema";

/**
 * Covers the saved-condition browse frame, non-persistent URL overrides, keyset
 * pagination, per-family and wholesale reset, submit-driven free text, legacy URL
 * normalization, and exact impression logging for shown pages. Run serially
 * to protect other suites' empty-list checks and to let the delayed-tab
 * test reuse the twelve JP-13 jobs that the first test publishes.
 */

interface SeedJob {
  title: string;
  description: string;
  employmentType?: string;
  sideJobAcceptance?: { available: boolean; detail?: string };
  jobLocation?: string;
  baseSalary?: { min: number; max?: number };
  /** The posting's flat skill list — the search band's vocabulary once `rebuildJobSkillVocabulary` runs. */
  skills?: string[];
  /** Minutes before now (fractions allowed — `interval '4.5 minutes'`). */
  publishedMinutesAgo?: number;
  published: boolean;
  chunk?: boolean;
}

/** Seed a job and, on demand, its description chunk; publication UI is covered separately. */
async function seedJob(organizationId: string, job: SeedJob): Promise<string> {
  return await withDb(async (client) => {
    const posting = {
      schemaVersion: JOB_POSTING_VERSION,
      title: job.title,
      description: job.description,
      hiringOrganization: { name: "matchwire" },
      ...(job.employmentType !== undefined && { employmentType: job.employmentType }),
      ...(job.sideJobAcceptance !== undefined && { sideJobAcceptance: job.sideJobAcceptance }),
      ...(job.jobLocation !== undefined && { jobLocation: job.jobLocation }),
      ...(job.baseSalary !== undefined && {
        baseSalary: { currency: "JPY", unit: "YEAR", ...job.baseSalary },
      }),
      ...(job.skills !== undefined && { skills: job.skills }),
    };
    const publishedAt = job.published
      ? `now() - interval '${job.publishedMinutesAgo ?? 0} minutes'`
      : "NULL";
    const result = await client.query<{ id: string }>(
      `INSERT INTO jobs (organization_id, title, posting, published_at)
       VALUES ($1, $2, $3, ${publishedAt}) RETURNING id`,
      [organizationId, job.title, JSON.stringify(posting)],
    );
    const id = result.rows[0]?.id;
    if (id === undefined) throw new Error("job seed failed");
    // Drafts converge to zero chunks (ADR-0082) — only published jobs index.
    if (job.published && (job.chunk ?? false)) {
      await client.query(
        `INSERT INTO chunks (owner_type, owner_id, source, section, text, embedding, embedding_model, embedding_dims)
         VALUES ('job', $1, 'job', 'description', $2, $3::vector, $4, $5)`,
        [
          id,
          job.description,
          JSON.stringify(embeddingFor(job.description)),
          E2E_EMBEDDING_MODEL,
          EMBEDDING_DIMENSIONS,
        ],
      );
    }
    return id;
  });
}

async function browseImpressionRefs(viewerToken: string): Promise<Set<string>> {
  return await withDb(async (client) => {
    const rows = (
      await client.query<{ item_ref: string; ranker_version: string }>(
        `SELECT item_ref, ranker_version FROM impressions
          WHERE viewer_token = $1 AND surface = 'web:job-browse'`,
        [viewerToken],
      )
    ).rows;
    for (const row of rows) {
      expect(row.ranker_version).toBe("browse:frame-recency:1");
    }
    return new Set(rows.map((row) => row.item_ref));
  });
}

test("Search uses saved preferences, paginates matching jobs and resets filter overrides", async ({
  page,
}) => {
  test.setTimeout(240_000);
  const suffix = randomUUID().slice(0, 8);
  const email = `searcher-${suffix}@example.com`;
  const matchText = `Build data pipelines and ETL in Python. ${suffix}`;

  await signIn(page, email, "Search Candidate");
  const candidate = await scenePersonByEmail(email);
  const { organizationId, subjectToken: candidateToken } = candidate;

  // Seed the saved JP-13 and JPY 5M frame directly, plus the saved employment
  // types the band copies as its default; conditions UI is covered elsewhere.
  await withDb((client) =>
    client.query(`UPDATE persons SET resume = resume || $2::jsonb WHERE id = $1`, [
      candidate.id,
      JSON.stringify({
        desiredLocations: ["JP-13"],
        desiredSalaries: [{ currency: "JPY", min: 5_000_000, unit: "YEAR" }],
        desiredEmploymentTypes: ["FULL_TIME", "PART_TIME"],
      }),
    ]),
  );

  const inFrame: string[] = [];
  for (let i = 0; i < 12; i += 1) {
    inFrame.push(
      await seedJob(organizationId, {
        title: `Job${String(i).padStart(2, "0")} ${suffix}`,
        description: i === 0 ? matchText : `Improve internal operations ${i}.`,
        employmentType: i < 6 ? "FULL_TIME" : "PART_TIME",
        jobLocation: "JP-13",
        baseSalary: { min: i < 2 ? 8_000_000 : 6_000_000 },
        ...(i === 0 && { skills: ["Go", "Kubernetes"] }),
        ...(i === 1 && { skills: ["Go"] }),
        publishedMinutesAgo: i,
        published: true,
        chunk: i === 0,
      }),
    );
  }
  const undisclosed = await seedJob(organizationId, {
    title: `Job with no employment type ${suffix}`,
    description: "The posting omits the employment type.",
    jobLocation: "JP-13",
    // Between Job04 and Job05 so it lands on page 1 of the "every type" view.
    publishedMinutesAgo: 4.5,
    published: true,
  });
  // This text-matching JP-27 job is outside the saved frame and must stay excluded.
  const outOfFrame = await seedJob(organizationId, {
    title: `Osaka job ${suffix}`,
    description: matchText,
    employmentType: "FULL_TIME",
    jobLocation: "JP-27",
    baseSalary: { min: 6_000_000 },
    publishedMinutesAgo: 30,
    published: true,
    chunk: true,
  });
  const draftJob = await seedJob(organizationId, {
    title: `Draft job ${suffix}`,
    description: matchText,
    // A draft's words never reach the vocabulary (only published postings count).
    skills: ["Rust"],
    published: false,
  });
  // Raw SQL seeds skip the publish choke's recount: stand the vocabulary once.
  await rebuildJobSkillVocabulary();

  const resumeBefore = await withDb(
    async (client) =>
      (
        await client.query<{ resume: unknown }>("SELECT resume FROM persons WHERE id = $1", [
          candidate.id,
        ])
      ).rows[0]?.resume,
  );

  // Default view uses saved conditions, newest-first, ten items per page. The
  // saved employment types ride as the default (no `emp` in the URL) inside the
  // frame: the count and the list are the same 12 FULL_TIME/PART_TIME rows, and
  // the condition row says so quietly.
  await page.goto("/search");
  await expect(page).not.toHaveURL(/emp=/);
  // Search is in primary navigation. That it is the current link is held by
  // `navigation.test.ts` and `app-shell.test.tsx` in apps/web.
  await expect(
    page.getByRole("navigation").getByRole("link", { name: "Search" }).first(),
  ).toBeVisible();
  await expect(page.getByTestId(`browse-${inFrame[0]}`)).toBeVisible();
  await expect(page.getByTestId(`browse-${inFrame[9]}`)).toBeVisible();
  await expect(page.getByTestId(`browse-${inFrame[10]}`)).toHaveCount(0);
  await expect(page.getByTestId(`browse-${undisclosed}`)).toHaveCount(0);
  await expect(page.getByTestId(`browse-${outOfFrame}`)).toHaveCount(0);
  await expect(page.getByTestId(`browse-${draftJob}`)).toHaveCount(0);
  await expect(page.getByTestId("search-frame-count")).toHaveText("12");
  await expect(page.getByTestId("search-count-band-JPY")).toHaveText("12");
  // copy-free: The pager formats the first, last and total job counts.
  await expect(page.getByTestId("pagination-range")).toHaveText("1–10 of 12");
  // The list is the count's own set, so nothing narrows it further.
  await expect(page.getByTestId("search-count-narrowed")).toHaveCount(0);
  await expect(page.getByTestId("search-chip-emp")).toHaveCount(0);
  await expect(page.getByTestId("search-cond-row")).toContainText(
    // copy-free: The chip joins both saved employment types after the field label.
    "Employment type: Full-time employee · Part-time",
  );
  // Browse state and `aria-current` stay synchronized.
  await expect(page.getByTestId("search-tab-browse")).toHaveAttribute("aria-current", "page");

  // Impressions correspond exactly to the shown page under the frame-recency ranker.
  const firstPageRefs = await browseImpressionRefs(candidateToken);
  expect([...firstPageRefs].sort()).toEqual([...inFrame.slice(0, 10)].sort());

  // The numbered pager (D-155): the range line above the list, Previous 1 2 Next
  // below it; a page link turns the page client-side and puts page=N in the URL.
  const pager = page.getByRole("navigation", { name: "Pagination" });
  await pager.getByRole("link", { name: "2", exact: true }).click();
  await expect(page).toHaveURL(/page=2/);
  await expect(page.getByTestId(`browse-${inFrame[10]}`)).toBeVisible();
  await expect(page.getByTestId(`browse-${inFrame[11]}`)).toBeVisible();
  // copy-free: The pager formats the first, last and total job counts.
  await expect(page.getByTestId("pagination-range")).toHaveText("11–12 of 12");
  await expect(pager.getByRole("link", { name: "2", exact: true })).toHaveAttribute(
    "aria-current",
    "page",
  );
  await expect(page.getByTestId(`browse-${undisclosed}`)).toHaveCount(0);
  await pager.getByRole("link", { name: "Previous" }).click();
  await expect(page).not.toHaveURL(/page=/);
  await expect(page.getByTestId(`browse-${inFrame[0]}`)).toBeVisible();
  // copy-free: The pager formats the first, last and total job counts.
  await expect(page.getByTestId("pagination-range")).toHaveText("1–10 of 12");
  const pagedRefs = await browseImpressionRefs(candidateToken);
  expect([...pagedRefs].sort()).toEqual([...inFrame].sort());

  // A page past the end is the last page and a non-number is page 1 — never a 400;
  // an old keyset cursor is simply not read.
  await page.goto("/search?page=99");
  await expect(pager.getByRole("link", { name: "2", exact: true })).toHaveAttribute(
    "aria-current",
    "page",
  );
  // copy-free: The pager formats the first, last and total job counts.
  await expect(page.getByTestId("pagination-range")).toHaveText("11–12 of 12");
  await page.goto("/search?page=abc");
  // copy-free: The pager formats the first, last and total job counts.
  await expect(page.getByTestId("pagination-range")).toHaveText("1–10 of 12");
  await page.goto("/search?cursor=stale");
  // copy-free: The pager formats the first, last and total job counts.
  await expect(page.getByTestId("pagination-range")).toHaveText("1–10 of 12");

  // Switching tabs drops the page position only: from page 2, the interests
  // tab's URL carries no page, and browse comes back on page 1 (D-149).
  await pager.getByRole("link", { name: "2", exact: true }).click();
  // copy-free: The pager formats the first, last and total job counts.
  await expect(page.getByTestId("pagination-range")).toHaveText("11–12 of 12");
  await expect(page).toHaveURL(/page=2/);
  await page.getByTestId("search-tab-interests").click();
  await expect(page).toHaveURL(/tab=interests/);
  await expect(page).not.toHaveURL(/page=/);
  await page.getByTestId("search-tab-browse").click();
  await expect(page).not.toHaveURL(/tab=/);
  await expect(page).not.toHaveURL(/page=/);
  // copy-free: The pager formats the first, last and total job counts.
  await expect(page.getByTestId("pagination-range")).toHaveText("1–10 of 12");

  // The conditions rail's terms link leads back to search.
  await page.goto("/conditions");
  await expect(page.getByTestId("conditions-rail-open-search")).toHaveText(
    "Open Search with these terms",
  );
  await page.getByTestId("conditions-rail-open-search").click();
  await expect(page).toHaveURL(/\/search$/);

  // The band opens with the saved types pressed; releasing one writes the
  // remaining set as a URL override and activates the family chip.
  const closedBox = await page.getByTestId("search-box").boundingBox();
  if (closedBox === null) throw new Error("search-box not rendered");
  await page.getByTestId("search-band-toggle").click();
  await expect(page.getByTestId("search-band")).toBeVisible();

  await expect(page.getByTestId("search-box").getByTestId("search-band")).toBeVisible();
  const openBox = await page.getByTestId("search-box").boundingBox();
  if (openBox === null) throw new Error("search-box not rendered");
  expect(openBox.height).toBeGreaterThan(closedBox.height);
  // Two independent columns at 1280px: occ → skl → office on the left
  // (D-103, D-133), loc over sal on the right, one 16px row gap between loc and sal.
  const rect = async (id: string) => {
    const box = await page.getByTestId(`search-band-group-${id}`).boundingBox();
    if (box === null) throw new Error(`search-band-group-${id} not rendered`);
    return { left: box.x, right: box.x + box.width, top: box.y, bottom: box.y + box.height };
  };
  const wide = {
    occ: await rect("occ"),
    skl: await rect("skl"),
    office: await rect("office"),
    loc: await rect("loc"),
    sal: await rect("sal"),
  };
  expect(wide.skl.left).toBe(wide.occ.left);
  expect(wide.office.left).toBe(wide.occ.left);
  expect(wide.skl.top).toBeGreaterThan(wide.occ.bottom);
  expect(wide.office.top).toBeGreaterThan(wide.skl.bottom);
  expect(wide.sal.left).toBe(wide.loc.left);
  expect(wide.loc.left).toBeGreaterThan(wide.occ.right);
  expect(Math.abs(wide.sal.top - wide.loc.bottom - 16)).toBeLessThanOrEqual(1);
  await page.getByTestId("search-band-toggle").click();
  await expect(page.getByTestId("search-band")).toHaveCount(0);
  const reclosedBox = await page.getByTestId("search-box").boundingBox();
  expect(reclosedBox?.height).toBe(closedBox.height);
  await page.getByTestId("search-band-toggle").click();
  await expect(page.getByTestId("search-band")).toBeVisible();

  await expect(page.getByTestId("search-band-emp-FULL_TIME")).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await expect(page.getByTestId("search-band-emp-PART_TIME")).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await expect(page.getByTestId("search-band-emp-INTERN")).toHaveAttribute("aria-pressed", "false");
  // Send the last digit through the keyboard. Filling the field again would
  // refocus it and hide an overlay that stole the keystroke.
  const read = (url: URL) => url.pathname === "/search.data";
  await page.route(read, async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 400));
    await route.continue();
  });
  const salary = page.getByTestId("search-band-salary-min-JPY");
  await salary.fill("800000");
  await new Promise((resolve) => setTimeout(resolve, 500));
  await page.keyboard.press("0");
  await expect(salary).toBeFocused();
  await expect(salary).toHaveValue("8000000");
  await expect(page).toHaveURL((url) => url.searchParams.get("sal") === "JPY:8000000");
  await expect(page.getByTestId("search-frame-count")).toHaveText("2");
  await page.getByTestId("search-reset-overrides").click();
  await expect(page).toHaveURL(/\/search$/);

  // Keep editing across fields before the first request can settle.
  const first = page.waitForRequest((request) => read(new URL(request.url())));
  await page.getByTestId("search-band-emp-FULL_TIME").click();
  await first;
  await salary.click();
  await salary.fill("8000000");
  await expect(page).toHaveURL(
    (url) =>
      url.searchParams.get("emp") === "PART_TIME" && url.searchParams.get("sal") === "JPY:8000000",
  );
  await expect(page.getByTestId("search-frame-count")).toHaveText("0");
  await expect(page.getByTestId("browse-empty")).toBeVisible();
  await expect(page.getByTestId("browse-list")).toHaveCount(0);
  await page.unroute(read);
  await page.getByTestId("search-chip-remove-sal").click();
  await expect(page.getByTestId("search-frame-count")).toHaveText("6");
  await page.getByTestId("search-reset-overrides").click();
  await expect(page).toHaveURL(/\/search$/);

  // --- Office frequency: always a range, the conditions page's rule ---------
  // No saved value = the whole scale pressed (no unset face, no reset hand).
  // A single step is an override: URL + chip. Pressing it again returns to
  // the whole scale, which is this person's baseline, so URL and chip go out.
  const officeStep = (level: string) => page.getByTestId(`search-band-workstyle-step-${level}`);
  const officeLevels = [
    "remote_only",
    "office_monthly",
    "office_1_2_days",
    "office_3_4_days",
    "office_daily_remote_ok",
    "office_daily",
  ];
  for (const level of officeLevels) {
    await expect(officeStep(level)).toHaveAttribute("aria-pressed", "true");
  }
  // copy-free: The retired workstyle reset label must remain absent.
  await expect(page.getByTestId("search-band-workstyle")).not.toContainText(
    "Back to no preference",
  );
  await officeStep("office_1_2_days").click();
  await expect(page).toHaveURL(/office=office_1_2_days\.\.office_1_2_days/);
  await expect(page.getByTestId("search-chip-office")).toContainText("1–2 days a week");
  await officeStep("office_1_2_days").click();
  await expect(page).not.toHaveURL(/office=/);
  await expect(page.getByTestId("search-chip-office")).toHaveCount(0);

  await expect(page.getByTestId("search-band-skills")).toContainText("Not limited");
  await expect(page.getByTestId("search-chip-skl")).toHaveCount(0);
  // A vocabulary hit: typing go offers the published spelling Go; picking it
  // writes `skl=Go`, lights the chip after the occupation segment, and narrows
  // the list (still newest-first) and BOTH rail numbers through one predicate.
  await page.getByTestId("search-band-skills-input").fill("go");
  await expect(page.getByTestId("search-band-skills-option-0")).toHaveText("Go");
  await expect(page.getByTestId("search-band-skills-create")).toHaveCount(0);
  await page.getByTestId("search-band-skills-option-0").click();
  await expect(page).toHaveURL(/skl=Go/);
  // copy-free: The chip combines the field label and the selected skill.
  await expect(page.getByTestId("search-chip-skl")).toContainText("Skills: Go");
  await expect(page.getByTestId("search-band-skills-chip-0")).toContainText("Go");
  await expect(page.getByTestId("search-band-skills")).not.toContainText("Not limited");
  // The chosen skill's tag and the condition row's pill fold a name their row cannot hold (D-355).
  await expectTypedValuesFold(page, ["search-band-skill-tag", "search-condition-skill"]);
  await expect(page.getByTestId(`browse-${inFrame[0]}`)).toBeVisible();
  await expect(page.getByTestId(`browse-${inFrame[1]}`)).toBeVisible();
  await expect(page.getByTestId(`browse-${inFrame[2]}`)).toHaveCount(0);
  await expect(page.getByTestId("search-frame-count")).toHaveText("2");
  await expect(page.getByTestId("search-count-band-JPY")).toHaveText("2");
  await expect(page.getByTestId("search-count-narrowed")).toHaveCount(0);
  // Two skills = both must be listed (ALL-OF): only Job00 lists Kubernetes too.
  await page.getByTestId("search-band-skills-input").fill("kube");
  await expect(page.getByTestId("search-band-skills-option-0")).toHaveText("Kubernetes");
  await page.getByTestId("search-band-skills-option-0").click();
  await expect(page).toHaveURL(/skl=Go&skl=Kubernetes/);
  // copy-free: The chip joins both selected skills after the field label.
  await expect(page.getByTestId("search-chip-skl")).toContainText("Skills: Go · Kubernetes");
  await expect(page.getByTestId(`browse-${inFrame[0]}`)).toBeVisible();
  await expect(page.getByTestId(`browse-${inFrame[1]}`)).toHaveCount(0);
  await expect(page.getByTestId("search-frame-count")).toHaveText("1");
  await expect(page.getByTestId("search-count-band-JPY")).toHaveText("1");
  // The band chip's × drops ONE word; the list and the count come back together.
  await page.getByTestId("search-band-skills-chip-1").getByRole("button").click();
  await expect(page).toHaveURL(/skl=Go/);
  await expect(page).not.toHaveURL(/Kubernetes/);
  await expect(page.getByTestId(`browse-${inFrame[1]}`)).toBeVisible();
  await expect(page.getByTestId("search-frame-count")).toHaveText("2");
  // The condition row's × drops the whole family: no `skl`, no chip, the default numbers.
  await page.getByTestId("search-chip-remove-skl").click();
  await expect(page).not.toHaveURL(/skl=/);
  await expect(page.getByTestId("search-chip-skl")).toHaveCount(0);
  await expect(page.getByTestId("search-frame-count")).toHaveText("12");
  await expect(page.getByTestId("search-count-band-JPY")).toHaveText("12");
  await expect(page.getByTestId(`browse-${inFrame[9]}`)).toBeVisible();
  // A word no published posting lists (the draft's Rust) is not a chip: the
  // settled list shows the one quiet note, no "add as typed" row, and Enter
  // adds nothing — the word stays where it was typed.
  await page.getByTestId("search-band-skills-input").fill("Rust");
  await expect(page.getByTestId("search-band-skills-empty-note")).toHaveText("No matching skills");
  await expect(page.getByTestId("search-band-skills-create")).toHaveCount(0);
  await expect(page.getByTestId("search-band-skills-listbox").getByRole("option")).toHaveCount(0);
  await page.getByTestId("search-band-skills-input").press("Enter");
  await expect(page).not.toHaveURL(/skl=/);
  await expect(page.getByTestId("search-chip-skl")).toHaveCount(0);
  await expect(page.getByTestId("search-band-skills-input")).toHaveValue("Rust");
  await page.getByTestId("search-band-skills-input").fill("");

  await page.getByTestId("search-band-emp-PART_TIME").click();
  await expect(page).toHaveURL(/emp=FULL_TIME/);
  await expect(page).not.toHaveURL(/PART_TIME/);
  await expect(page.getByTestId("search-chip-emp")).toBeVisible();
  await expect(page.getByTestId("search-frame-count")).toHaveText("6"); // the frame counts employment
  await expect(page.getByTestId("search-count-band-JPY")).toHaveText("6"); // and so does the band
  await expect(page.getByTestId("search-count-narrowed")).toHaveCount(0);
  await expect(page.getByTestId(`browse-${inFrame[6]}`)).toHaveCount(0); // PART_TIME filtered out

  // Pressing every type is the "no employment condition" spelling: the URL
  // carries all five, the frame counts the undisclosed job (13) and shows it,
  // and the chip reads Not limited. × returns to the saved default (12).
  for (const type of ["TEMPORARY", "CONTRACTOR", "PART_TIME", "INTERN"]) {
    await page.getByTestId(`search-band-emp-${type}`).click();
  }
  await expect(page).toHaveURL(/emp=INTERN/);
  await expect(page.getByTestId("search-count-narrowed")).toHaveCount(0);
  await expect(page.getByTestId("search-frame-count")).toHaveText("13");
  await expect(page.getByTestId("search-count-band-JPY")).toHaveText("12"); // the strict band skips the undisclosed salary
  await expect(page.getByTestId(`browse-${undisclosed}`)).toBeVisible();
  await expect(page.getByTestId("search-chip-emp")).toContainText("Not limited");
  // copy-free: The pager formats the first, last and total job counts.
  await expect(page.getByTestId("pagination-range")).toHaveText("1–10 of 13");
  await page.getByTestId("search-chip-remove-emp").click();
  await expect(page).not.toHaveURL(/emp=/);
  await expect(page.getByTestId("search-chip-emp")).toHaveCount(0);
  // copy-free: The pager formats the first, last and total job counts.
  await expect(page.getByTestId("pagination-range")).toHaveText("1–10 of 12");
  await expect(page.getByTestId("search-frame-count")).toHaveText("12");

  // Re-establish the FULL_TIME override for the salary and reset steps below.
  await page.getByTestId("search-band-emp-PART_TIME").click();
  await expect(page).toHaveURL(/emp=FULL_TIME/);
  await expect(page.getByTestId("search-chip-emp")).toBeVisible();

  // The shared SalaryRows control applies a JPY 7M minimum under the FULL_TIME
  // override: the frame keeps the two 8M FULL_TIME jobs (the salary-undisclosed
  // job is out on employment), the strict band keeps the same two.
  await page.getByTestId("search-band-salary-min-JPY").fill("7000000");
  await expect(page).toHaveURL(/sal=JPY%3A7000000|sal=JPY:7000000/);
  await expect(page.getByTestId("search-chip-sal")).toBeVisible();
  await expect(page.getByTestId("search-frame-count")).toHaveText("2");
  await expect(page.getByTestId("search-count-band-JPY")).toHaveText("2");

  // × reverts ONE family — salary back to the saved baseline (5M) --------
  await page.getByTestId("search-chip-remove-sal").click();
  await expect(page).not.toHaveURL(/sal=/);
  await expect(page.getByTestId("search-chip-sal")).toHaveCount(0);
  await expect(page.getByTestId("search-frame-count")).toHaveText("6");
  await expect(page.getByTestId("search-count-band-JPY")).toHaveText("6");
  await expect(page.getByTestId("search-chip-emp")).toBeVisible(); // emp survives

  // Wholesale reset removes the condition overrides and retains `q`. That it
  // retains `tab` too is held by `search-params.test.ts` in apps/web.
  await page.getByTestId("search-query").fill(`Job ${suffix}`);
  await page.getByTestId("search-submit").click();
  await expect(page).toHaveURL(/q=/);
  await expect(page).toHaveURL(/emp=FULL_TIME/); // overrides carried through submit
  await page.getByTestId("search-reset-overrides").click();
  await expect(page).toHaveURL(/q=/);
  await expect(page).not.toHaveURL(/emp=/);

  // Resetting preferences drops skills with the other families; a deep link stands
  // the chip alone; `skl=` is absence (not 400). That an empty value
  // among values is refused is held by `search-params.test.ts` in apps/web.
  await page.goto("/search?skl=Go&emp=FULL_TIME");
  await expectHydrated(page);
  await expect(page.getByTestId("search-chip-skl")).toBeVisible();
  await expect(page.getByTestId("search-chip-emp")).toBeVisible();
  await expect(page.getByTestId("search-frame-count")).toHaveText("2");
  await page.getByTestId("search-reset-overrides").click();
  await expect(page).not.toHaveURL(/skl=/);
  await expect(page).not.toHaveURL(/emp=/);
  await expect(page.getByTestId("search-chip-skl")).toHaveCount(0);
  await expect(page.getByTestId("search-frame-count")).toHaveText("12");
  await page.goto("/search?skl=Go");
  await expect(page.getByTestId("search-chip-skl")).toBeVisible();
  await expect(page.getByTestId("search-frame-count")).toHaveText("2");
  await page.goto("/search?skl=");
  await expect(page.getByTestId("search-chip-skl")).toHaveCount(0);
  await expect(page.getByTestId("search-frame-count")).toHaveText("12");

  // Submitted free text still excludes jobs outside the saved frame.
  await page.goto("/search");
  await expectHydrated(page);
  await page.getByTestId("search-query").fill(matchText);
  await page.getByTestId("search-submit").click();
  await expect(page.getByTestId(`hit-${inFrame[0]}`)).toBeVisible();
  await expect(page.getByTestId(`hit-snippet-${inFrame[0]}`)).toHaveText(matchText);
  await expect(page.getByTestId(`hit-${outOfFrame}`)).toHaveCount(0);
  await expect(page.getByTestId(`hit-${draftJob}`)).toHaveCount(0);
  // copy-free: The result summary includes the number of jobs shown.
  await expect(page.getByTestId("search-topk")).toContainText("Showing top 1 jobs");
  const searchRows = await withDb(
    async (client) =>
      (
        await client.query<{ item_ref: string; ranker_version: string }>(
          `SELECT item_ref, ranker_version FROM impressions
            WHERE viewer_token = $1 AND surface = 'web:job-search'`,
          [candidateToken],
        )
      ).rows,
  );
  expect(searchRows.map((row) => row.item_ref)).toEqual([inFrame[0]]);
  expect(searchRows.map((row) => row.ranker_version)).toEqual([
    "job-search:company-name+dense-owner:3",
  ]);

  // Free text composes with the skills condition (the facet's TS lane): the
  // submit carries `skl` in its hidden inputs, Job00 (lists Go and Kubernetes)
  // is the one chunk-bearing in-frame hit under either word, and a word no
  // posting lists empties the result.
  await page.goto("/search?skl=Go");
  await expectHydrated(page);
  await page.getByTestId("search-query").fill(matchText);
  await page.getByTestId("search-submit").click();
  await expect(page).toHaveURL(/q=/);
  await expect(page).toHaveURL(/skl=Go/);
  await expect(page.getByTestId(`hit-${inFrame[0]}`)).toBeVisible();
  await expect(page.getByTestId("search-chip-skl")).toBeVisible();
  await page.goto(`/search?q=${encodeURIComponent(matchText)}&skl=Go&skl=Kubernetes`);
  await expect(page.getByTestId(`hit-${inFrame[0]}`)).toBeVisible();
  await page.goto(`/search?q=${encodeURIComponent(matchText)}&skl=Rust`);
  await expect(page.getByTestId("search-empty")).toBeVisible();
  await expect(page.getByTestId(`hit-${inFrame[0]}`)).toHaveCount(0);

  // The profile in the database remains unchanged after an override.
  const resumeAfter = await withDb(
    async (client) =>
      (
        await client.query<{ resume: unknown }>("SELECT resume FROM persons WHERE id = $1", [
          candidate.id,
        ])
      ).rows[0]?.resume,
  );
  expect(resumeAfter).toEqual(resumeBefore);

  // Legacy facet parameters normalize with 301 while preserving `q`.
  const legacy = await page.request.get(
    "/search?employmentType=FULL_TIME&jobLocation=JP-13&minBaseSalary=6000000&q=python",
    { maxRedirects: 0 },
  );
  expect(legacy.status()).toBe(301);
  const location = legacy.headers().location ?? "";
  expect(location).toContain("emp=FULL_TIME");
  expect(location).toContain("loc=JP-13");
  expect(location).toMatch(/sal=JPY(%3A|:)6000000/);
  expect(location).toContain("q=python");
  expect(location).not.toContain("employmentType");

  // The loader answers an overlay it cannot read with 400; which tokens are
  // unreadable is search-params.test.ts's.
  expect((await page.request.get("/search?sal=banana")).status()).toBe(400);

  // --- Normalize an unknown ?tab= value to browse. --------------------------
  await page.goto("/search?tab=bogus");
  await expect(page.getByTestId("search-tab-browse")).toHaveAttribute("aria-current", "page");
  await expect(page.getByTestId("browse-list")).toBeVisible();

  // Empty results expose a path back to condition review.
  await page.goto("/search?sal=JPY:99000000");
  await expectHydrated(page);
  await expect(page.getByTestId("browse-empty")).toBeVisible();
  await page.getByTestId("browse-empty-open-band").click();
  await expect(page.getByTestId("search-band")).toBeVisible();

  // At 375px, assert the search surface itself has no horizontal overflow. The
  // shared shell header is outside this surface's responsibility.
  await page.setViewportSize({ width: 375, height: 812 });
  await page.goto("/search");
  await expectHydrated(page);
  await expect(page.getByTestId("browse-list")).toBeVisible();
  await page.getByTestId("search-band-toggle").click();
  await expect(page.getByTestId("search-band")).toBeVisible();
  const narrowTop = async (id: string) => {
    const box = await page.getByTestId(`search-band-group-${id}`).boundingBox();
    if (box === null) throw new Error(`search-band-group-${id} not rendered`);
    return { top: box.y, bottom: box.y + box.height };
  };
  const narrow = {
    occ: await narrowTop("occ"),
    skl: await narrowTop("skl"),
    office: await narrowTop("office"),
    loc: await narrowTop("loc"),
    sal: await narrowTop("sal"),
  };
  expect(narrow.occ.top).toBeLessThan(narrow.skl.top);
  expect(narrow.skl.top).toBeLessThan(narrow.office.top);
  expect(narrow.office.top).toBeLessThan(narrow.loc.top);
  expect(narrow.loc.top).toBeLessThan(narrow.sal.top);
  expect(Math.abs(narrow.skl.top - narrow.occ.bottom - 16)).toBeLessThanOrEqual(1);
  expect(Math.abs(narrow.office.top - narrow.skl.bottom - 16)).toBeLessThanOrEqual(1);
  const mainOverflow = await page.evaluate(() => {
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
  expect(mainOverflow).toBeLessThanOrEqual(0);
});

test("Saved jobs include past interests outside the frame and support removal and undo", async ({
  page,
}) => {
  test.setTimeout(240_000);
  const suffix = randomUUID().slice(0, 8);
  const email = `interester-${suffix}@example.com`;

  await signIn(page, email, "Interests Candidate");
  const candidate = await personByEmail(email);
  const organizationId = candidate.organizationId;

  // Use JP-01 to stay disjoint from the JP-13 scenarios; the historical-interest lens must ignore this frame.
  await withDb((client) =>
    client.query(`UPDATE persons SET resume = resume || $2::jsonb WHERE id = $1`, [
      candidate.id,
      JSON.stringify({
        desiredLocations: ["JP-01"],
        desiredSalaries: [{ currency: "JPY", min: 5_000_000, unit: "YEAR" }],
      }),
    ]),
  );

  const inFrameJob = await seedJob(organizationId, {
    title: `In-frame job ${suffix}`,
    description: "This job matches the saved preferences.",
    employmentType: "FULL_TIME",
    jobLocation: "JP-01",
    baseSalary: { min: 6_000_000 },
    published: true,
  });
  // The interest record retains an out-of-frame JP-27 job because this lens reads history.
  const outFrameJob = await seedJob(organizationId, {
    title: `Out-of-frame job ${suffix}`,
    description: "This job falls outside the saved preferences.",
    employmentType: "FULL_TIME",
    jobLocation: "JP-27",
    baseSalary: { min: 6_000_000 },
    published: true,
  });
  const stalledJob = await seedJob(organizationId, {
    title: `Job of interest ${suffix}`,
    description: "The candidate expressed interest in this job.",
    employmentType: "FULL_TIME",
    jobLocation: "JP-01",
    baseSalary: { min: 6_000_000 },
    published: true,
  });

  // Express through the UI — the ONE writer path end-to-end (ADR-0084).
  await page.goto(`/search/${inFrameJob}`);
  await expectHydrated(page);
  await page.getByTestId("job-star").click();
  // The star turns on optimistically; the toast comes from the server's
  // answer, so it is the proof the write landed before the next goto.
  await expect(page.getByTestId("toast").filter({ hasText: "Saved to your list" })).toBeVisible();
  await expect(page.getByTestId("job-star")).toHaveAttribute("data-saved", "true");
  // The button names its next operation (D-153): Unsave once the star is on.
  await expect(page.getByTestId("job-star")).toHaveText("Unsave");
  await page.goto(`/search/${outFrameJob}`);
  await expectHydrated(page);
  await expect(page.getByTestId("job-star")).toHaveText("Save");
  await page.getByTestId("job-star").click();
  await expect(page.getByTestId("toast").filter({ hasText: "Saved to your list" })).toBeVisible();
  await expect(page.getByTestId("job-star")).toHaveAttribute("data-saved", "true");
  await page.goto(`/search/${stalledJob}`);
  await expectHydrated(page);
  await page.getByTestId("verb-interested").click();
  await expect(page.getByTestId("my-verb")).toBeVisible();

  // The tab count is the browse lens's trace of the records; the tab is
  // the door into the full interest lens.
  await page.goto("/search");
  await expect(page.getByTestId("search-tab-interests")).toContainText("3");

  const browseRow = page.getByTestId(`browse-${inFrameJob}`);
  const rowStar = browseRow.getByTestId(`job-star-${inFrameJob}`);
  const rowPublished = browseRow.getByTestId(`browse-published-${inFrameJob}`);
  await expect(rowStar).toHaveAttribute("data-saved", "true");
  await expect(rowStar).toHaveText("Unsave");
  await expect(rowPublished).toHaveText("Posted today");
  const [starBox, publishedBox] = await Promise.all([
    rowStar.boundingBox(),
    rowPublished.boundingBox(),
  ]);
  if (starBox === null || publishedBox === null) throw new Error("card geometry unreadable");
  expect(
    Math.abs(starBox.x + starBox.width - (publishedBox.x + publishedBox.width)),
  ).toBeLessThanOrEqual(1);
  expect(publishedBox.y).toBeGreaterThan(starBox.y + starBox.height - 1);
  await page.getByTestId("search-tab-interests").click();
  await expect(page).toHaveURL(/tab=interests/);
  await expect(page.getByTestId("interests-list")).toBeVisible();

  // Switching tabs preserves URL condition overrides.
  await page.goto("/search?emp=FULL_TIME");
  await expectHydrated(page);
  await page.getByTestId("search-tab-interests").click();
  await expect(page).toHaveURL(/tab=interests/);
  await expect(page).toHaveURL(/emp=FULL_TIME/);

  // The full list is newest-first, retains out-of-frame jobs, and names each verb.
  await expect(page.getByTestId("search-tab-interests")).toHaveAttribute("aria-current", "page");
  const rows = page.getByTestId("interests-list").locator("li");
  await expect(rows).toHaveCount(3);
  await expect(rows.nth(0)).toContainText(`Job of interest ${suffix}`);
  await expect(rows.nth(1)).toContainText(`Out-of-frame job ${suffix}`); // Historical lens ignores the frame.
  await expect(rows.nth(2)).toContainText(`In-frame job ${suffix}`);
  await expect(page.getByTestId(`interest-verb-${stalledJob}`)).toHaveText(
    "You told them you're interested today",
  );
  await expect(page.getByTestId(`interest-verb-${inFrameJob}`)).toHaveText("Saved today");
  // The interest row is the browse card's body: the posting's excerpt and its
  // condition row, and the one sentence at the bottom-right — same right edge
  // as the star, below it (the geometry the browse card pins above).
  const interestRow = page.getByTestId(`interest-${inFrameJob}`);
  // copy-free: This excerpt comes from the seeded job description.
  await expect(interestRow).toContainText("This job matches the saved preferences.");
  // copy-free: This excerpt comes from the seeded job description.
  await expect(page.getByTestId(`interest-${stalledJob}`)).toContainText(
    "The candidate expressed interest in this job.",
  );
  await expect(interestRow).toContainText("Full-time employee");
  const [interestStarBox, interestVerbBox] = await Promise.all([
    interestRow.getByTestId(`job-star-${inFrameJob}`).boundingBox(),
    interestRow.getByTestId(`interest-verb-${inFrameJob}`).boundingBox(),
  ]);
  if (interestStarBox === null || interestVerbBox === null) {
    throw new Error("interest card geometry unreadable");
  }
  expect(
    Math.abs(
      interestStarBox.x + interestStarBox.width - (interestVerbBox.x + interestVerbBox.width),
    ),
  ).toBeLessThanOrEqual(1);
  expect(interestVerbBox.y).toBeGreaterThan(interestStarBox.y + interestStarBox.height - 1);
  await expect(page.getByTestId(`job-star-${stalledJob}`)).toHaveAttribute("data-saved", "false");
  await expect(page.getByTestId(`job-star-${stalledJob}`)).toHaveText("Save");
  await expect(page.getByTestId(`job-star-${inFrameJob}`)).toHaveAttribute("data-saved", "true");
  // The frame count remains visible on the interest lens.
  await expect(page.getByTestId("search-frame-count")).toBeVisible();

  // Removal and undo append two compensating verbs instead of rewriting history.
  await page.getByTestId(`job-star-${inFrameJob}`).click();
  await expect(page.getByTestId(`interest-${inFrameJob}`)).toHaveCount(0);
  await expect(page.getByTestId("search-tab-interests")).toContainText("2");
  await expect(page.getByTestId("toast-action")).toHaveText("Undo");
  await page.getByTestId("toast-action").click(); // Undo appends a new saved record.
  await expect(page.getByTestId(`interest-${inFrameJob}`)).toBeVisible();
  // The restored record returns to the top with its new timestamp.
  await expect(page.getByTestId("interests-list").locator("li").nth(0)).toContainText(
    `In-frame job ${suffix}`,
  );
  const kinds = await withDb(async (client) =>
    (
      await client.query<{ kind: string }>(
        `SELECT i.kind FROM interests i JOIN persons p ON p.subject_token = i.person_token
            WHERE p.id = $1 AND i.job_id = $2 ORDER BY i.occurred_at`,
        [candidate.id, inFrameJob],
      )
    ).rows.map((row) => row.kind),
  );
  expect(kinds).toEqual(["saved", "dismissed", "saved"]);

  // Job detail carries `from=interests`; the browser's own back returns to
  // the interest lens.
  await page
    .getByTestId("interests-list")
    .getByRole("link", { name: `Out-of-frame job ${suffix}` })
    .click();
  await expect(page).toHaveURL(new RegExp(`/search/${outFrameJob}\\?from=interests`));
  await expect(page.getByTestId("posting-title")).toBeVisible();
  await page.goBack();
  await expect(page).toHaveURL(/\/search\?(?:[^#]*&)?tab=interests/);
  await expect(page.getByTestId("interests-list")).toBeVisible();

  await page.goto(`/search/${stalledJob}`);
  await expectHydrated(page);
  await page.getByTestId("verb-withdraw-interest").click();
  await expect(
    page.getByTestId("toast").filter({ hasText: "Withdrew your interest" }),
  ).toBeVisible();
  await expect(page.getByTestId("verb-interested")).toBeVisible();
  const stalledKinds = await withDb(async (client) =>
    (
      await client.query<{ kind: string }>(
        `SELECT i.kind FROM interests i JOIN persons p ON p.subject_token = i.person_token
            WHERE p.id = $1 AND i.job_id = $2 ORDER BY i.created_at, i.id`,
        [candidate.id, stalledJob],
      )
    ).rows.map((row) => row.kind),
  );
  expect(stalledKinds).toEqual(["interested", "withdrawn"]);
});

/** The browse pager's number link, read from the one pager the lens draws. */
function browsePageLink(page: Page, label: string) {
  return page
    .getByTestId("search-lens")
    .getByRole("navigation")
    .getByRole("link", { name: label, exact: true });
}

test("Delayed tab and page changes keep Search interactive and leave the counts available", async ({
  page,
}) => {
  test.setTimeout(240_000);
  const suffix = randomUUID().slice(0, 8);
  const email = `lens-searcher-${suffix}@example.com`;
  await signIn(page, email, "Lens Candidate");
  const candidate = await personByEmail(email);
  // The same saved frame as the walk above (JP-13, JPY 5M, both types): the
  // twelve in-frame jobs it seeded are organization-wide, so the browse list
  // crosses the ten-row page boundary here too; this walk seeds nothing.
  await withDb((client) =>
    client.query(`UPDATE persons SET resume = resume || $2::jsonb WHERE id = $1`, [
      candidate.id,
      JSON.stringify({
        desiredLocations: ["JP-13"],
        desiredSalaries: [{ currency: "JPY", min: 5_000_000, unit: "YEAR" }],
        desiredEmploymentTypes: ["FULL_TIME", "PART_TIME"],
      }),
    ]),
  );

  await page.goto("/search");
  await expect(page.getByTestId("shell-header")).toHaveAttribute("data-hydrated", "true");
  const lens = page.getByTestId("search-lens");
  const rail = page.getByTestId("search-count-card");
  await expect(lens).toHaveAttribute("aria-busy", "false");
  await expect(page.getByTestId("search-tab-browse")).toHaveAttribute("aria-current", "page");
  await expect(browsePageLink(page, "2")).toBeVisible();
  // The triggers whose `disabled` and `aria-current` are watched are the
  // tabs (one selector: the observer appends `[disabled]` to it); the pager's
  // numbers are anchors and cannot be disabled.
  await installTabMoveObservers(page, {
    busyTestId: "search-lens",
    triggerSelector: '[data-testid^="search-tab-"]',
  });
  await delayTabReads(page);

  // Tabs: the pressed tab's underline moves before the read returns.
  await page.getByTestId("search-tab-interests").click();
  await expect(page.getByTestId("search-tab-interests")).toHaveAttribute("aria-current", "page");
  await expect(page).toHaveURL(/\/search\?tab=interests$/);
  await expect(lens).toHaveAttribute("aria-busy", "false");
  await expect(page.getByTestId("interests-section")).toBeVisible();
  await page.getByTestId("search-tab-browse").click();
  await expect(page.getByTestId("search-tab-browse")).toHaveAttribute("aria-current", "page");
  await expect(page).toHaveURL(/\/search$/);
  await expect(lens).toHaveAttribute("aria-busy", "false");
  await expect(page.getByTestId("browse-section")).toBeVisible();
  // The browse pager.
  await browsePageLink(page, "2").click();
  await expect(page).toHaveURL(/\/search\?page=2$/);
  await expect(browsePageLink(page, "2")).toHaveAttribute("aria-current", "page");
  await expect(lens).toHaveAttribute("aria-busy", "false");
  await browsePageLink(page, "1").click();
  await expect(page).toHaveURL(/\/search$/);
  await expect(lens).toHaveAttribute("aria-busy", "false");
  // The rail never waits: its count is the frame's, not the tab's or the page's.
  await expect(rail).not.toHaveAttribute("aria-busy", /.*/);
  await expect(lens.getByTestId("search-count-card")).toHaveCount(0);

  const delayed = await readTabMoveCounts(page);
  expect(delayed).toBeDefined();
  expect(delayed?.scrims).toBe(0);
  expect(delayed?.busy).toBeGreaterThanOrEqual(4);
  expect(delayed?.pending).toBeGreaterThanOrEqual(1);
  expect(delayed?.disabledWhileBusy).toBe(0);
  expect(delayed?.underlineFirst).toBeGreaterThanOrEqual(2);
  await expect(page.getByTestId("tab-pending")).toHaveCount(0);
  await expect(page.locator('[data-testid^="search-tab-"][disabled]')).toHaveCount(0);

  // The control round: the same moves with no delay show neither the scrim
  // nor the pending face.
  await undelayTabReads(page);
  await resetTabMoveCounts(page);
  await page.getByTestId("search-tab-interests").click();
  await expect(page).toHaveURL(/\/search\?tab=interests$/);
  await expect(lens).toHaveAttribute("aria-busy", "false");
  await page.getByTestId("search-tab-browse").click();
  await expect(page).toHaveURL(/\/search$/);
  await expect(lens).toHaveAttribute("aria-busy", "false");
  await browsePageLink(page, "2").click();
  await expect(page).toHaveURL(/\/search\?page=2$/);
  await expect(lens).toHaveAttribute("aria-busy", "false");
  const undelayed = await readTabMoveCounts(page);
  expect(undelayed).toBeDefined();
  expect(undelayed?.scrims).toBe(0);
  expectNoPendingUnderBudget(undelayed);
  expect(undelayed?.disabledWhileBusy).toBe(0);
});

import { randomUUID } from "node:crypto";
import { expect, type Locator, type Page, type Route, test } from "@playwright/test";
import { gripRead, holdPageRereads, walkCutCardRead } from "../helpers/card-read-failed";
import { withDb } from "../helpers/db";
import { expectHydrated } from "../helpers/hydration";
import {
  expectMoveStillFails,
  holdPageClock,
  MATCH_BEAT_MS,
  walkLostPageRereads,
} from "../helpers/page-reread-failed";
import { personByEmail, signIn, signInBoth } from "../helpers/session";
import { CANDIDATE_PROFILE_VERSION, JOB_POSTING_VERSION } from "@matchwire/schema";
import enCommon from "../../web/app/locales/en/common.json" with { type: "json" };

test.describe.configure({ mode: "serial" });

const suffix = randomUUID().slice(0, 8);
const staffEmail = `matched-staff-${suffix}@example.com`;

let organizationId = "";
let staffId = "";
let jobId = "";
let otherJobId = "";
let first: Awaited<ReturnType<typeof seedMatchedCandidate>>;
let second: Awaited<ReturnType<typeof seedMatchedCandidate>>;

async function seedJob(title: string): Promise<string> {
  return await withDb(async (client) => {
    const result = await client.query<{ id: string }>(
      `INSERT INTO jobs (organization_id, title, posting, published_at)
       VALUES ($1, $2, $3, now() - interval '2 days') RETURNING id`,
      [
        organizationId,
        title,
        JSON.stringify({
          schemaVersion: JOB_POSTING_VERSION,
          title,
          description: "E2E matched candidates posting.",
          hiringOrganization: { name: "matchwire" },
          jobLocation: "JP-13",
          baseSalary: { currency: "JPY", min: 7_000_000, max: 9_000_000, unit: "YEAR" },
          remote: "hybrid",
        }),
      ],
    );
    const id = result.rows[0]?.id;
    if (id === undefined) throw new Error("job seed failed");
    await client.query(
      `INSERT INTO job_staff_assignments (organization_id, job_id, person_id, role)
       VALUES ($1, $2, $3, 'owner')`,
      [organizationId, id, staffId],
    );
    return id;
  });
}

/** A candidate person made eligible for the fit chips (desires the postings fit), with one standing card on `onJobId`. */
async function seedMatchedCandidate(
  name: string,
  onJobId: string,
): Promise<{ id: string; token: string; cardId: string }> {
  return await withDb(async (client) => {
    const person = (
      await client.query<{ id: string; subject_token: string }>(
        `INSERT INTO persons (name, email, resume) VALUES ($1, $2, $3) RETURNING id, subject_token`,
        [
          name,
          `matched-candidate-${randomUUID().slice(0, 8)}@example.com`,
          JSON.stringify({
            schemaVersion: CANDIDATE_PROFILE_VERSION,
            basics: { name },
            work: [{ name: "Current Employer", position: "SRE" }],
            desiredLocations: ["JP-13"],
            desiredSalaries: [{ currency: "JPY", min: 6_000_000, unit: "YEAR" }],
            mobility: "actively_looking",
          }),
        ],
      )
    ).rows[0];
    if (person === undefined) throw new Error("person seed failed");
    const card = (
      await client.query<{ id: string }>(
        `INSERT INTO match_cards (person_id, job_id, organization_id, drawn_at, round, position)
         VALUES ($1, $2, $3, now() - interval '1 hour', 1, 0) RETURNING id`,
        [person.id, onJobId, organizationId],
      )
    ).rows[0];
    if (card === undefined) throw new Error("card seed failed");
    return { id: person.id, token: person.subject_token, cardId: card.id };
  });
}

async function signInOwner(page: Page): Promise<void> {
  await signInBoth(page, staffEmail, "Matched Staff");
}

/** Sign the owner in and hold their ids for the seeds — a walk that seeds its own job stands without the first walk. */
async function signInOwnerForSeeds(page: Page): Promise<void> {
  await signInOwner(page);
  const staff = await personByEmail(staffEmail);
  organizationId = staff.organizationId;
  staffId = staff.id;
}

test("Home, Decisions and the job room count the same matched candidates", async ({ page }) => {
  test.setTimeout(180_000);
  await signInOwner(page);
  const staff = await personByEmail(staffEmail);
  organizationId = staff.organizationId;
  staffId = staff.id;
  jobId = await seedJob(`Matched job A ${suffix}`);
  otherJobId = await seedJob(`Matched job B ${suffix}`);
  first = await seedMatchedCandidate(`Alex One ${suffix}`, jobId);
  second = await seedMatchedCandidate(`Blair Two ${suffix}`, jobId);

  // Home: the section stands after the kinds the counterpart waits on, with
  // its count and the cards; the board's job card says the same number.
  await page.goto("/org");
  const section = page.getByTestId("home-kind-matched");
  await expect(section).toBeVisible();
  await expect(page.getByTestId("home-kind-count-matched")).toHaveText("2");
  await expect(section.getByTestId(`decision-card-matched-${first.cardId}`)).toBeVisible();
  await expect(section.getByTestId(`decision-card-matched-${second.cardId}`)).toBeVisible();
  await expect(page.getByTestId("decision-kind-chip")).toHaveCount(0);
  // copy-free: The board shows the number of people for the seeded job.
  await expect(page.getByTestId(`home-board-people-${jobId}`)).toHaveText("2 people for this job");
  await expect(page.getByTestId(`home-board-people-${otherJobId}`)).toHaveText(
    // copy-free: The board shows the number of people for the seeded job.
    "0 people for this job",
  );
  // The card's face: the anonymous name (no grant), the origin chip, the fit chips, the two hands.
  const card = section.getByTestId(`decision-card-matched-${first.cardId}`);
  await expect(card.getByTestId(`decision-card-matched-${first.cardId}-origin`)).toContainText(
    "Matched ·",
  );
  await expect(
    card.getByTestId(`decision-card-matched-${first.cardId}-fit-salary`),
  ).toHaveAttribute("data-fit", "fit");
  await expect(card.getByTestId("decision-matched-propose")).toHaveText("Propose");
  await expect(card.getByTestId("decision-matched-pass")).toHaveText("Pass");

  // The tab: the same two, the range in the tab's own number.
  await page.goto("/org/decisions");
  await expect(page.getByTestId("decisions-tab-matched")).toBeVisible();
  await expect(page.getByTestId("decisions-tab-matched")).toContainText("2");
  await page.goto("/org/decisions?tab=matched");
  await expect(page.getByTestId("decisions-tab-matched")).toHaveAttribute("aria-selected", "true");
  // copy-free: The range includes both endpoints and the total.
  await expect(page.getByTestId("pagination-range")).toHaveText("1–2 of 2");
  await expect(
    page.getByTestId("decisions-queue").getByTestId("decision-matched-pass"),
  ).toHaveCount(2);

  // The job room's band reads the same set with the same number.
  await page.goto(`/jobs/${jobId}`);
  await expect(page.getByTestId("room-matches")).toBeVisible();
  // copy-free: The job room includes the number of people.
  await expect(page.getByTestId("room-people-count")).toHaveText("2 people");
  await expect(page.getByTestId(`room-match-${first.id}`)).toBeVisible();
  await expect(page.getByTestId(`room-match-${first.id}-fit-salary`)).toHaveAttribute(
    "data-fit",
    "fit",
  );
  await expect(page.getByTestId(`decision-matched-pass-${first.id}`)).toBeVisible();
  await expect(page.getByTestId("match-score-band")).toHaveCount(0);
});

test("Proposing the matched job reduces the card count but keeps both people on the job", async ({
  page,
}) => {
  test.setTimeout(180_000);
  await signInOwner(page);
  await page.goto("/org");
  const section = page.getByTestId("home-kind-matched");
  const card = section.getByTestId(`decision-card-matched-${second.cardId}`);
  await expect(card).toBeVisible();
  // The picker opens with this job checked; sending as-is proposes this job only.
  await card.getByTestId("decision-matched-propose").click();
  const picker = card.getByTestId("decision-matched-picker");
  await expect(picker.getByTestId(`room-propose-check-${jobId}`)).toBeChecked();
  await picker.getByTestId("room-propose-submit").click();
  await expect(page.getByTestId("toast").filter({ hasText: "Proposed:" })).toBeVisible();
  await expect(card).toHaveCount(0);

  // A fresh read of the home: the section counts the one card still open,
  // the board's line still counts both people (D-132).
  await page.goto("/org");
  await expect(page.getByTestId("home-kind-count-matched")).toHaveText("1");
  await expect(section.getByTestId(`decision-card-matched-${first.cardId}`)).toBeVisible();
  // copy-free: The board shows the number of people for the seeded job.
  await expect(page.getByTestId(`home-board-people-${jobId}`)).toHaveText("2 people for this job");

  // The room's band: the same two, the proposed one as a row awaiting their answer without the card's hands.
  await page.goto(`/jobs/${jobId}`);
  // copy-free: The job room includes the number of people.
  await expect(page.getByTestId("room-people-count")).toHaveText("2 people");
  await expect(page.getByTestId(`room-match-${first.id}`)).toBeVisible();
  await expect(page.getByTestId(`decision-matched-pass-${first.id}`)).toBeVisible();
  await expect(page.getByTestId(`room-match-${second.id}`)).toBeVisible();
  await expect(page.getByTestId(`room-people-proposals-${second.id}`)).toContainText(
    "awaiting their answer",
  );
  await expect(page.getByTestId(`decision-matched-pass-${second.id}`)).toHaveCount(0);
});

test("Retry the picker, propose another job and undo a pass on a different card", async ({
  page,
}) => {
  test.setTimeout(180_000);
  await signInOwner(page);
  const lowered = await seedMatchedCandidate(`Casey Three ${suffix}`, jobId);
  const passed = await seedMatchedCandidate(`Dana Four ${suffix}`, jobId);

  await page.goto("/org/decisions?tab=matched");
  const card = page.getByTestId(`decision-card-matched-${lowered.cardId}`);
  await expect(card).toBeVisible();
  const picker = card.getByTestId("decision-matched-picker");
  const passCard = page.getByTestId(`decision-card-matched-${passed.cardId}`);

  // The picker's read is cut off at the first press of
  // Propose. The card and the page stay, the picker opens and says so
  // where the rows go — inside the card at the 320 floor too — and read
  // again, the rows arrive with the matched job checked. This tab re-reads
  // itself every fifteen seconds, a picker's rows with it: held still while
  // the walks below count the reads they ask for.
  const seePageAgain = await holdPageRereads(page);
  await walkCutCardRead(page, {
    errors: enCommon.error,
    readPath: `/candidates/${lowered.id}/proposal-options.data`,
    open: () => card.getByTestId("decision-matched-propose").click(),
    banner: "decision-matched-read-failed",
    kept: async () => {
      await expect(picker).toBeVisible();
      await expect(picker.getByTestId("room-propose")).toHaveCount(0);
      await expect(picker.locator('[aria-busy="true"]')).toHaveCount(0);
      await expect(passCard).toBeVisible();
      await expect(page).toHaveURL(/\/org\/decisions\?tab=matched$/);
    },
    contentShown: async () => {
      await expect(picker.getByTestId("room-propose-list")).toBeVisible();
      await expect(picker.getByTestId(`room-propose-check-${jobId}`)).toBeChecked();
      await expect(picker.locator('input[type="checkbox"]:enabled').first()).toBeFocused();
    },
    narrowBox: card,
  });
  await card.getByTestId("decision-matched-propose").click();
  await expect(picker).toHaveCount(0);

  // The other card's picker is opened and closed — its rows stay
  // on the page and are read again behind every write here (D-241) — and
  // from here that re-read alone is cut off, under the send below.
  const closedReread = await gripRead(
    page,
    `/candidates/${passed.id}/proposal-options.data`,
    enCommon.error,
  );
  await passCard.getByTestId("decision-matched-propose").click();
  await expect(passCard.getByTestId("room-propose-list")).toBeVisible();
  await passCard.getByTestId("decision-matched-propose").click();
  await expect(passCard.getByTestId("decision-matched-picker")).toHaveCount(0);
  closedReread.cut();

  await card.getByTestId("decision-matched-propose").click();
  await expect(picker.getByTestId("room-propose-list")).toBeVisible();
  await expect(picker.getByTestId(`room-propose-check-${jobId}`)).toBeChecked();
  await expect(picker.getByTestId(`room-propose-matched-${jobId}`)).toHaveText("Matched job");
  await expect(picker.getByTestId("room-propose-row-terms")).toBeVisible();
  // Lower the matched job, propose the other one: one send, two records.
  await picker.getByTestId(`room-propose-check-${jobId}`).uncheck();
  await picker.getByTestId(`room-propose-check-${otherJobId}`).check();
  await picker.getByTestId("room-propose-submit").click();
  await expect(page.getByTestId("toast").filter({ hasText: "Proposed:" })).toBeVisible();
  await expect(card).toHaveCount(0);
  // The closed picker's re-read was cut off: the page and the send's result stay.
  await expect.poll(() => closedReread.dropped().length).toBeGreaterThanOrEqual(1);
  await closedReread.pageKept();
  await expect(passCard).toBeVisible();
  // The line is back: opened again, the picker — whose last answer is the
  // failed one — reads once more and shows its rows, with no Banner.
  closedReread.restore();
  const rowsRead = closedReread.passed().length;
  await passCard.getByTestId("decision-matched-propose").click();
  await expect.poll(() => closedReread.passed().length).toBe(rowsRead + 1);
  await expect(passCard.getByTestId("room-propose-list")).toBeVisible();
  await expect(page.getByTestId("decision-matched-read-failed")).toHaveCount(0);
  await passCard.getByTestId("decision-matched-propose").click();
  await expect(passCard.getByTestId("decision-matched-picker")).toHaveCount(0);
  expect(closedReread.passed()).toHaveLength(rowsRead + 1);
  await closedReread.release();
  await seePageAgain();
  const written = await withDb(async (client) => ({
    passes: (
      await client.query<{ kind: string; job_id: string }>(
        "SELECT kind, job_id FROM match_declines WHERE person_id = $1 AND released_at IS NULL",
        [lowered.id],
      )
    ).rows,
    offers: (
      await client.query<{ job_id: string }>(
        `SELECT job_id FROM interests WHERE person_token = $1 AND kind = 'offered'`,
        [lowered.token],
      )
    ).rows,
  }));
  expect(written.passes).toEqual([{ kind: "match_passed", job_id: jobId }]);
  expect(written.offers).toEqual([{ job_id: otherJobId }]);

  // Pass on the other card: the reason-less record, the count down,
  // the undo brings the card back, and neither history gains a row.
  await passCard.getByTestId("decision-matched-pass").click();
  const passToast = page.getByTestId("toast").filter({ hasText: "Pass recorded:" });
  await expect(passToast).toBeVisible();
  await expect(passCard).toHaveCount(0);
  await passToast.getByTestId("toast-action").click();
  await expect(page.getByTestId("toast").filter({ hasText: "Undone." })).toBeVisible();
  await expect(page.getByTestId(`decision-card-matched-${passed.cardId}`)).toBeVisible();
  const released = await withDb(
    async (client) =>
      (
        await client.query<{ released: boolean }>(
          "SELECT released_at IS NOT NULL AS released FROM match_declines WHERE person_id = $1",
          [passed.id],
        )
      ).rows,
  );
  expect(released).toEqual([{ released: true }]);
  await page.goto("/org/decisions?tab=log");
  // copy-free: The history must omit this seeded name.
  await expect(page.getByTestId("decisions-log")).not.toContainText(`Dana Four ${suffix}`);
});

test("Show the candidate’s interest and note on the existing card", async ({ page }) => {
  test.setTimeout(180_000);
  // The candidate: a real session, one standing card on the owner's job.
  const candidateEmail = await signIn(page, `matched-candidate-${suffix}@example.com`, "Erin Five");
  const candidate = await personByEmail(candidateEmail);
  const card = await withDb(async (client) => {
    await client.query(`UPDATE persons SET resume = resume || $2::jsonb WHERE id = $1`, [
      candidate.id,
      JSON.stringify({
        work: [{ name: "Current Employer", position: "SRE" }],
        desiredLocations: ["JP-13"],
        desiredSalaries: [{ currency: "JPY", min: 6_000_000, unit: "YEAR" }],
        mobility: "actively_looking",
      }),
    ]);
    const row = (
      await client.query<{ id: string; subject_token: string }>(
        `INSERT INTO match_cards (person_id, job_id, organization_id, drawn_at, round, position)
         VALUES ($1, $2, $3, now() - interval '1 hour', 1, 0)
         RETURNING id, (SELECT subject_token FROM persons WHERE id = $1) AS subject_token`,
        [candidate.id, jobId, organizationId],
      )
    ).rows[0];
    if (row === undefined) throw new Error("card seed failed");
    return row;
  });

  // The owner's tab: the card stands; the candidate's interest with a note
  // arrives on it within the re-read interval, the card keeping its place.
  await signInOwner(page);
  await page.goto("/org/decisions?tab=matched");
  const ownerCard = page.getByTestId(`decision-card-matched-${card.id}`);
  await expect(ownerCard).toBeVisible();
  await expect(ownerCard.getByTestId(`decision-card-matched-${card.id}-interest`)).toHaveCount(0);
  await withDb((client) =>
    client.query(
      `INSERT INTO interests
         (organization_id, provenance, occurred_at, actor_token, direction, person_token, job_id, kind, note)
       VALUES ($1, 'provided', now(), $2, 'person_to_job', $2, $3, 'interested', $4)`,
      [
        organizationId,
        card.subject_token,
        jobId,
        "I am interested in your infrastructure upgrade.",
      ],
    ),
  );
  await withDb((client) =>
    client.query(
      `UPDATE match_cards SET answered_at = now(), answer = 'interested' WHERE id = $1`,
      [card.id],
    ),
  );
  // The pair keeps its place and its card (the key is the pair, R5); the
  // standing row — and so the card's testid — moves from the card row to the
  // interest row, and the arrival line and the note appear on it.
  await expect(ownerCard).toHaveCount(0, { timeout: 25_000 });
  const arrived = page.getByTestId("decisions-queue").locator('[data-testid$="-interest"]');
  await expect(arrived).toHaveCount(1, { timeout: 25_000 });
  await expect(arrived.first()).toContainText("Interest arrived");
  await expect(page.getByTestId("decisions-queue")).toContainText(
    // copy-free: The quote contains the note from the candidate.
    "From the candidate: I am interested in your infrastructure upgrade.",
  );
});

test("Restore a draft, offer to create a new one and quote the sent note on the staff card", async ({
  page,
}) => {
  test.setTimeout(180_000);
  // Stands on its own: the owner's organization is read here when the first
  // test of the file did not run in this process.
  if (organizationId === "") {
    await signInOwner(page);
    const staff = await personByEmail(staffEmail);
    organizationId = staff.organizationId;
    staffId = staff.id;
  }
  const foundJobId = await seedJob(`Matched job C ${suffix}`);
  // The candidate found the job themselves: no card, and a draft their own
  // Make a draft kept on an earlier visit (the row the press writes).
  const candidateEmail = await signIn(page, `outreach-candidate-${suffix}@example.com`, "Fran Six");
  const candidate = await personByEmail(candidateEmail);
  const kept = "I would like to help bring instrument maintenance in-house.";
  await withDb(async (client) => {
    await client.query(`UPDATE persons SET resume = resume || $2::jsonb WHERE id = $1`, [
      candidate.id,
      JSON.stringify({
        work: [{ name: "Current Employer", position: "SRE" }],
        desiredLocations: ["JP-13"],
        desiredSalaries: [{ currency: "JPY", min: 6_000_000, unit: "YEAR" }],
        mobility: "actively_looking",
      }),
    ]);
    await client.query(
      `INSERT INTO interest_note_drafts (person_id, job_id, body, generated_at)
       VALUES ($1, $2, $3, now() - interval '1 day')`,
      [candidate.id, foundJobId, kept],
    );
  });

  await page.goto(`/search/${foundJobId}`);
  const box = page.getByTestId("posting-note");
  await expect(box).toHaveValue(kept);
  await expect(page.getByTestId("posting-match-chip")).toHaveCount(0);
  await expect(page.getByTestId("verb-pass-match")).toHaveCount(0);
  const pill = page.getByTestId("posting-polish");
  await expect(pill).toHaveAttribute("data-mode", "polish");
  await expect(pill).toContainText("Polish");

  // Emptying the box turns the same pill into Make a draft. It sends
  // nothing: with a generator it fills the box, without one (this lane holds
  // no key) the box stays empty — either way a toast says which.
  await box.fill("");
  await expect(pill).toHaveAttribute("data-mode", "draft");
  await expect(pill).toContainText("Make a draft");
  await pill.click();
  await expect(
    page.getByTestId("toast").filter({ hasText: /Made a draft\.|Could not make a draft\./ }),
  ).toBeVisible({ timeout: 30_000 });
  // The person sends the kept draft when nothing new came back, the new one otherwise.
  if ((await box.inputValue()) === "") await box.fill(kept);
  await expect(pill).toHaveAttribute("data-mode", "polish");
  const sent = await box.inputValue();

  await page.getByTestId("verb-interested").click();
  await expect(page.getByTestId("toast").filter({ hasText: "Shared your interest" })).toBeVisible();
  await expect(page.getByTestId("my-note")).toContainText(sent);
  // The kept draft outlives the send (it is the person's own, never the note).
  const rows = await withDb(
    async (client) =>
      (
        await client.query<{ n: string }>(
          "SELECT count(*) AS n FROM interest_note_drafts WHERE person_id = $1 AND job_id = $2",
          [candidate.id, foundJobId],
        )
      ).rows[0]?.n,
  );
  expect(rows).toBe("1");

  // The company's side: the pair stands on the owner's tab with
  // the search origin and the note quoted.
  await signInOwner(page);
  await page.goto("/org/decisions?tab=matched");
  const queue = page.getByTestId("decisions-queue");
  await expect(queue).toContainText("Interested from search");
  // copy-free: The quote contains the note from the candidate.
  await expect(queue).toContainText(`From the candidate: ${sent}`);
});

/**
 * A half-done hand held in the page's own state: the first matched card's
 * picker, opened, with its first row's check turned the other way. Returns
 * the look that finds it exactly so.
 */
async function leavePickerHalfDone(scope: Locator): Promise<() => Promise<void>> {
  await scope.locator('[data-testid^="decision-matched-propose"]').first().click();
  const list = scope.getByTestId("room-propose-list").first();
  await expect(list).toBeVisible();
  const check = list.locator('input[type="checkbox"]:enabled').first();
  const turned = !(await check.isChecked());
  await check.setChecked(turned);
  return async () => {
    await expect(list).toBeVisible();
    await expect(check).toBeChecked({ checked: turned });
  };
}

test("Keep the picker and navigation through missed refreshes until new cards arrive", async ({
  page,
}) => {
  test.setTimeout(300_000);
  await signInOwnerForSeeds(page);
  const rereadJobId = await seedJob(`Refresh job ${suffix}`);
  const standing = await seedMatchedCandidate(`Erin Five ${suffix}`, rereadJobId);
  await seedMatchedCandidate(`Fran Six ${suffix}`, rereadJobId);
  await holdPageClock(page);
  const header = page.getByTestId("shell-header");
  const countOf = async (testId: string): Promise<number> =>
    Number(/\d+/.exec(await page.getByTestId(testId).innerText())?.[0] ?? Number.NaN);
  const says = (count: number) => new RegExp(`(^|\\D)${count}(\\D|$)`);

  // AC1 — the matched tab (it draws its own shell: one read a beat).
  await page.goto("/org/decisions?tab=matched");
  const queue = page.getByTestId("decisions-queue");
  await expect(page.getByTestId(`decision-card-matched-${standing.cardId}`)).toBeVisible();
  const tabCount = await countOf("decisions-tab-matched");
  let pickerKept = await leavePickerHalfDone(queue);
  await walkLostPageRereads(page, {
    errors: enCommon.error,
    beatMs: MATCH_BEAT_MS,
    readPath: "/org/decisions.data",
    readsPerBeat: 1,
    cut: "read",
    kept: async () => {
      await pickerKept();
      await expect(page.getByTestId("decisions-tab-matched")).toHaveText(says(tabCount));
      await expect(header).toBeVisible();
    },
    change: async () => {
      await seedMatchedCandidate(`Gale Seven ${suffix}`, rereadJobId);
    },
    refreshed: async () => {
      await expect(page.getByTestId("decisions-tab-matched")).toHaveText(says(tabCount + 1));
      await pickerKept();
    },
  });

  // AC2 — the staff home, inside the shell: the shell's read and the page's are both lost.
  await page.goto("/org");
  const section = page.getByTestId("home-kind-matched");
  await expect(section).toBeVisible();
  const homeCount = await countOf("home-kind-count-matched");
  const badge = await header.innerText();
  pickerKept = await leavePickerHalfDone(section);
  await walkLostPageRereads(page, {
    errors: enCommon.error,
    beatMs: MATCH_BEAT_MS,
    readPath: "/org.data",
    readsPerBeat: 2,
    cut: "read",
    kept: async () => {
      await pickerKept();
      await expect(page.getByTestId("home-kind-count-matched")).toHaveText(`${homeCount}`);
      await expect(header).toBeVisible();
      // The shell's own read was lost with the page's: the badge is as it stood.
      await expect.poll(() => header.innerText()).toBe(badge);
    },
    change: async () => {
      await seedMatchedCandidate(`Harper Eight ${suffix}`, rereadJobId);
    },
    refreshed: async () => {
      await expect(page.getByTestId("home-kind-count-matched")).toHaveText(`${homeCount + 1}`);
      await pickerKept();
      await expect(header).toBeVisible();
    },
  });

  // AC3 — the job room's band, inside the shell.
  await page.goto(`/jobs/${rereadJobId}`);
  const band = page.getByTestId("room-matches");
  await expect(band).toBeVisible();
  await expect(page.getByTestId(`room-match-${standing.id}`)).toBeVisible();
  pickerKept = await leavePickerHalfDone(band);
  let arrived: Awaited<ReturnType<typeof seedMatchedCandidate>> | undefined;
  await walkLostPageRereads(page, {
    errors: enCommon.error,
    beatMs: MATCH_BEAT_MS,
    readPath: `/jobs/${rereadJobId}.data`,
    readsPerBeat: 2,
    cut: "read",
    kept: async () => {
      await pickerKept();
      await expect(page.getByTestId(`room-match-${standing.id}`)).toBeVisible();
      await expect(header).toBeVisible();
    },
    change: async () => {
      arrived = await seedMatchedCandidate(`Ira Nine ${suffix}`, rereadJobId);
    },
    refreshed: async () => {
      await expect(page.getByTestId(`room-match-${arrived?.id}`)).toBeVisible();
      await pickerKept();
      await expect(header).toBeVisible();
    },
  });
});

test("Offline refreshes keep the picker and panel while failed navigation and post-submit reads show an error", async ({
  page,
}) => {
  test.setTimeout(300_000);
  await signInOwnerForSeeds(page);
  const lineJobId = await seedJob(`Offline job ${suffix}`);
  const standing = await seedMatchedCandidate(`Jo Ten ${suffix}`, lineJobId);
  await holdPageClock(page);
  const says = (count: number) => new RegExp(`(^|\\D)${count}(\\D|$)`);

  // AC5 — the browser is offline: nothing is intercepted, the failure is the browser's own.
  await page.goto("/org/decisions?tab=matched");
  const card = page.getByTestId(`decision-card-matched-${standing.cardId}`);
  await expect(card).toBeVisible();
  const tab = page.getByTestId("decisions-tab-matched");
  const tabCount = Number(/\d+/.exec(await tab.innerText())?.[0] ?? Number.NaN);
  const pickerKept = await leavePickerHalfDone(card);
  // The open picker re-reads its rows with the page; offline, that read is lost too. Nobody pressed for it: the
  // rows and the turned check stay, and the picker says nothing (the walk itself holds the page to no new alert).
  const pickerRows = card.getByTestId("room-propose-list").locator('input[type="checkbox"]');
  const rowsBefore = await pickerRows.count();
  const pickerSilent = async () => {
    await expect(card.getByTestId("decision-matched-read-failed")).toHaveCount(0);
    await expect(page.getByText(enCommon.error.readFailed)).toHaveCount(0);
  };
  await walkLostPageRereads(page, {
    errors: enCommon.error,
    beatMs: MATCH_BEAT_MS,
    readPath: "/org/decisions.data",
    readsPerBeat: 1,
    cut: "line",
    kept: async () => {
      await pickerKept();
      await pickerSilent();
      await expect(pickerRows).toHaveCount(rowsBefore);
      await expect(tab).toHaveText(says(tabCount));
    },
    change: async () => {
      await seedMatchedCandidate(`Kit Eleven ${suffix}`, lineJobId);
      // A job that became proposable behind the dropped line: the beat that arrives brings its row.
      await seedJob(`Job added while offline ${suffix}`);
    },
    refreshed: async () => {
      await expect(tab).toHaveText(says(tabCount + 1));
      await expect(pickerRows).toHaveCount(rowsBefore + 1);
      await pickerKept();
      await pickerSilent();
    },
  });

  // The candidate's panel, opened from the card and scrolled down: the same beats re-read it, and it keeps what
  // it shows, where it was scrolled to, without a word in its pinned notice seat.
  await card.getByTestId("person-ref-chip").first().click();
  const panel = page.getByTestId("list-detail-panel");
  await expect(panel).toBeVisible();
  const panelBody = page.getByTestId("panel-body");
  await expect(panelBody).toHaveAttribute("aria-busy", "false");
  const panelTitle = await page.getByTestId("panel-title").innerText();
  const scrolledTo = await panelBody.evaluate((body) => {
    body.scrollTop = body.scrollHeight;
    return body.scrollTop;
  });
  const panelKept = async () => {
    await expect(page.getByTestId("panel-read-failed")).toHaveCount(0);
    await expect(page.getByText(enCommon.error.readFailed)).toHaveCount(0);
    await expect(page.getByTestId("panel-title")).toHaveText(panelTitle);
    await expect(panelBody).toHaveAttribute("aria-busy", "false");
    expect(await panelBody.evaluate((body) => body.scrollTop)).toBe(scrolledTo);
  };
  await walkLostPageRereads(page, {
    errors: enCommon.error,
    beatMs: MATCH_BEAT_MS,
    readPath: "/org/decisions.data",
    readsPerBeat: 1,
    cut: "line",
    kept: panelKept,
    change: async () => {},
    refreshed: panelKept,
  });
  await page.getByTestId("slide-over-close").click();
  await expect(panel).toHaveCount(0);

  // The line D-295 keeps: the re-read behind a hand that was pressed still
  // fails into the error screen. The pass is written; only its re-read is lost.
  // The page's own beats are held still first: a beat in flight at the write
  // would share its re-read, and that overlap is kept by design.
  const seePageAgain = await holdPageRereads(page);
  const isPageRead = (url: URL) => url.pathname === "/org/decisions.data";
  await page.route(isPageRead, async (route) => {
    if (route.request().method() === "GET") await route.abort("failed");
    else await route.continue();
  });
  const written = page.waitForResponse(
    (response) => isPageRead(new URL(response.url())) && response.request().method() === "POST",
  );
  await card.getByTestId("decision-matched-pass").click();
  expect((await written).ok()).toBe(true);
  await expect(page.getByText(enCommon.error.loadFailed)).toBeVisible();
  await page.unroute(isPageRead);
  await seePageAgain();

  // AC6 — and so does a move to another page: from the home, the queue's read is cut off.
  await page.goto("/org");
  await expect(page.getByTestId("home-kind-matched")).toBeVisible();
  await expectMoveStillFails(page, {
    errors: enCommon.error,
    readPath: "/org/decisions.data",
    // The home's own door to the queue, beside its Decisions heading.
    move: () => page.locator('main a[href="/org/decisions"]').first().click(),
  });
});

test("Keyboard actions preserve focus during submission and move it after a card leaves", async ({
  page,
}) => {
  test.setTimeout(180_000);
  await signInOwnerForSeeds(page);
  const job = await seedJob(`Keyboard job ${suffix}`);
  for (let n = 0; n < 5; n += 1) await seedMatchedCandidate(`Focus Candidate ${n} ${suffix}`, job);
  const nextTabStaysIn = async (frame: Locator): Promise<void> => {
    await page.keyboard.press("Tab");
    await expect
      .poll(() =>
        frame.evaluate(
          (box) => box !== document.activeElement && box.contains(document.activeElement),
        ),
      )
      .toBe(true);
  };

  // Home: the card hides at the press, and the kind's section takes the focus.
  await page.goto("/org");
  await expectHydrated(page);
  const homeSection = page.getByTestId("home-kind-matched");
  const homeCards = homeSection.locator('[data-testid^="decision-card-matched-"]');
  await expect(homeCards.nth(1)).toBeVisible();
  const answered = await homeCards.nth(0).getAttribute("data-testid");
  await homeCards.nth(0).getByTestId("decision-matched-pass").focus();
  const passSaved = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      new URL(response.url()).pathname.startsWith("/org/decisions"),
  );
  await page.keyboard.press("Enter");
  await expect(page.getByTestId(answered ?? "")).toHaveCount(0);
  await expect(homeSection).toBeFocused();
  await nextTabStaysIn(homeSection);
  // The card hid at the press, before the answer: the walk leaves the page
  // only once the pass is saved, or the room would still draw the pair.
  await passSaved;

  // The room's band: the row stays for the length of the send, and the
  // pressed button keeps the focus for all of it — it spins and cannot be
  // pressed, and the presses that land on it meanwhile send nothing. The row
  // leaves after the re-read and the fade, and the band's section takes the
  // focus once the row is gone.
  await page.goto(`/jobs/${job}`);
  await expectHydrated(page);
  const band = page.getByTestId("room-matches");
  const passes = page
    .getByTestId("room-matches-list")
    .locator('[data-testid^="decision-matched-pass-"]');
  const standing = await passes.count();
  expect(standing).toBeGreaterThanOrEqual(3);
  const pressed = await passes.nth(0).getAttribute("data-testid");
  const hand = page.getByTestId(pressed ?? "");
  let sends = 0;
  let line: "cut" | "held" = "cut";
  let letGo = (): void => {};
  const onSend = async (route: Route): Promise<void> => {
    if (route.request().method() !== "POST") return route.continue();
    sends += 1;
    if (line === "cut") return route.abort("connectionfailed");
    await new Promise<void>((resolve) => {
      letGo = resolve;
    });
    return route.continue();
  };
  await page.route("**/org/decisions.data*", onSend);

  // The send is cut: the row stays, and the focus is still on its button.
  await hand.focus();
  await page.keyboard.press("Enter");
  await expect.poll(() => sends).toBe(1);
  await expect(hand).toBeEnabled();
  await expect(hand).not.toHaveAttribute("aria-busy", "true");
  await expect(hand).toBeFocused();

  // The send is held: Enter and Space on the spinning button send nothing.
  line = "held";
  await page.keyboard.press("Enter");
  await expect.poll(() => sends).toBe(2);
  await expect(hand).toHaveAttribute("aria-busy", "true");
  await expect(hand).toBeDisabled();
  await expect(hand).toBeFocused();
  for (let press = 0; press < 3; press += 1) await page.keyboard.press("Enter");
  await page.keyboard.press("Space");
  await expect(hand).toBeFocused();
  expect(sends).toBe(2);
  letGo();
  await expect(hand).toHaveCount(0);
  await expect(band).toBeFocused();
  await expect(band).toHaveAccessibleName(/.+/);
  await nextTabStaysIn(band);
  expect(sends).toBe(2);
  await page.unroute("**/org/decisions.data*", onSend);

  // In the panel beside the list the same holds: the button that was pressed
  // has the focus when its answer is in, and the next Tab goes on from it —
  // not back to the top of the panel. Pressed twice, the person is where the
  // walk found them.
  await page
    .getByTestId("room-matches-list")
    .locator('[data-testid^="room-match-door-"]')
    .first()
    .click();
  const panel = page.getByTestId("list-detail-panel");
  await expect(panel).toBeVisible();
  const panelBody = page.getByTestId("panel-body");
  await expect(panelBody).toHaveAttribute("aria-busy", "false");
  const keep = panel.locator('[data-testid^="watchlist-toggle-"]');
  for (let press = 0; press < 2; press += 1) {
    const before = (await keep.getAttribute("aria-pressed")) ?? "";
    await keep.focus();
    await page.keyboard.press("Enter");
    await expect(keep).not.toHaveAttribute("aria-pressed", before);
    await expect(keep).toBeEnabled();
    await expect(panelBody).toHaveAttribute("aria-busy", "false");
    await expect(keep).toBeFocused();
  }
  await page.keyboard.press("Tab");
  expect(
    await keep.evaluate((button) => {
      const landed = document.activeElement;
      return (
        landed !== null &&
        button.closest('[data-testid="list-detail-panel"]')?.contains(landed) === true &&
        (button.compareDocumentPosition(landed) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0
      );
    }),
    "Tab goes on to a control after the pressed button, inside the panel",
  ).toBe(true);
  await page.getByTestId("slide-over-close").click();
  await expect(panel).toHaveCount(0);

  // The pair's other answer, Propose, is sent by the picker's own form:
  // the card leaves once the proposal has landed, and the tab panel takes
  // the focus the same way.
  await page.goto("/org/decisions?tab=matched");
  await expectHydrated(page);
  const tabCards = page
    .getByTestId("decisions-queue")
    .locator('[data-testid^="decision-card-matched-"]');
  await expect(tabCards.nth(1)).toBeVisible();
  const proposed = await tabCards.nth(0).getAttribute("data-testid");
  const proposedCard = page.getByTestId(proposed ?? "");
  await proposedCard.getByTestId("decision-matched-propose").click();
  await expect(proposedCard.getByTestId("room-propose-list")).toBeVisible();
  await proposedCard.getByTestId("room-propose-submit").focus();
  await page.keyboard.press("Enter");
  await expect(proposedCard).toHaveCount(0);
  await expect(page.getByTestId("decisions-tab-panel")).toBeFocused();
});

import { randomUUID } from "node:crypto";
import { expect, type Page, test } from "@playwright/test";
import { seedScenePublishedJob } from "../helpers/candidate-seed";
import { withDb } from "../helpers/db";
import { expectHydrated } from "../helpers/hydration";
import { holdListReads } from "../helpers/list-reads";
import { watchPanelFace } from "../helpers/panel-face";
import { expectManualTabActivation } from "../helpers/manual-tabs";
import { prepareColdPanelOpen, delayResidentReads } from "../helpers/panel-reads";
import {
  delayTabReads,
  expectNoPendingUnderBudget,
  installTabMoveObservers,
  readTabMoveCounts,
  resetTabMoveCounts,
  undelayTabReads,
} from "../helpers/tab-moves";
import { personByEmail, signIn, signInBoth } from "../helpers/session";
import { expectTypedValuesFold } from "../helpers/typed-value-fold";
import enDecisions from "../../web/app/locales/en/decisions.json" with { type: "json" };
import { CANDIDATE_PROFILE_VERSION, JOB_POSTING_VERSION } from "@matchwire/schema";

/**
 * Covers the candidate's Decisions walks: the zero-transition slot walk, the
 * agreement round, the agreed-terms seats, and the doors a person holding
 * both sessions takes into Decisions.
 */

async function seedConversation(
  personId: string,
  minutesAgo = 60,
): Promise<{ jobId: string; threadId: string }> {
  return await withDb(async (client) => {
    // Persons are service-global; org-owned rows scope to the sole seeded org.
    const organization = (
      await client.query<{ id: string }>(
        "SELECT id FROM organizations ORDER BY created_at ASC LIMIT 1",
      )
    ).rows[0];
    if (organization === undefined) throw new Error("no organization seeded");
    const organizationId = organization.id;
    const employer = (
      await client.query<{ id: string }>(
        `INSERT INTO persons (name, resume)
           VALUES ('Hannah Reed', $1) RETURNING id`,
        [
          JSON.stringify({
            schemaVersion: CANDIDATE_PROFILE_VERSION,
            basics: { name: "Hannah Reed" },
          }),
        ],
      )
    ).rows[0];
    const jobId = await seedScenePublishedJob({
      organizationId,
      title: "SRE (outreach)",
      description: "Help build the reliability team.",
      orgName: "Acme Inc.",
    });
    const thread = (
      await client.query<{ id: string }>(
        `INSERT INTO threads (organization_id, subject_kind, subject_ref, created_at)
           VALUES ($1, 'job', $2, now() - $3 * interval '1 minute') RETURNING id`,
        [organizationId, jobId, minutesAgo],
      )
    ).rows[0];
    await client.query(
      `INSERT INTO thread_topics (organization_id, thread_id, kind, ref, opened_at)
         SELECT organization_id, id, 'job', subject_ref, created_at FROM threads WHERE id = $1`,
      [thread?.id],
    );
    await client.query(
      `INSERT INTO thread_participants (organization_id, thread_id, person_id, role)
         VALUES ($1, $2, $3, 'candidate'), ($1, $2, $4, 'employer')`,
      [organizationId, thread?.id, personId, employer?.id],
    );
    await client.query(
      `INSERT INTO messages (organization_id, thread_id, sender_person_id, body, created_at)
         VALUES ($1, $2, $3, 'Your experience caught my eye.', now() - $4 * interval '1 minute')`,
      [organizationId, thread?.id, employer?.id, minutesAgo],
    );
    return { jobId, threadId: thread?.id as string };
  });
}

async function interestKinds(personId: string): Promise<string[]> {
  return await withDb(async (client) =>
    (
      await client.query<{ kind: string }>(
        `SELECT i.kind FROM interests i
           JOIN persons p ON p.subject_token = i.person_token
          WHERE p.id = $1 ORDER BY i.created_at, i.id`,
        [personId],
      )
    ).rows.map((row) => row.kind),
  );
}

async function seedProposal(
  personId: string,
  titles: string[],
): Promise<{ organizationId: string; jobIds: string[] }> {
  return await withDb(async (client) => {
    const organization = (
      await client.query<{ id: string }>(
        "SELECT id FROM organizations ORDER BY created_at ASC LIMIT 1",
      )
    ).rows[0];
    if (organization === undefined) throw new Error("no organization seeded");
    const person = (
      await client.query<{ subject_token: string }>(
        "SELECT subject_token FROM persons WHERE id = $1",
        [personId],
      )
    ).rows[0];
    if (person === undefined) throw new Error("person missing");
    // The proposing staff member: the mutual completion opens the pair's chat
    // with the offer's actor as the employer participant, so the actor must
    // be a real person.
    const employer = (
      await client.query<{ subject_token: string }>(
        `INSERT INTO persons (name, resume) VALUES ('Hannah Reed', $1) RETURNING subject_token`,
        [
          JSON.stringify({
            schemaVersion: CANDIDATE_PROFILE_VERSION,
            basics: { name: "Hannah Reed" },
          }),
        ],
      )
    ).rows[0];
    if (employer === undefined) throw new Error("employer seed failed");
    const jobIds: string[] = [];
    for (const title of titles) {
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
              description: `Join us as a ${title}.`,
              hiringOrganization: { name: "Acme Inc." },
              jobLocation: "JP-13",
              baseSalary: { currency: "JPY", min: 8_000_000, max: 12_000_000, unit: "YEAR" },
            }),
          ],
        )
      ).rows[0];
      if (job === undefined) throw new Error("job seed failed");
      jobIds.push(job.id);
      await client.query(
        `INSERT INTO interests
           (organization_id, provenance, occurred_at, actor_token, direction, person_token, job_id, kind)
         VALUES ($1, 'provided', now() - interval '1 hour', $4, 'job_to_person', $2, $3, 'offered')`,
        [organization.id, person.subject_token, job.id, employer.subject_token],
      );
    }
    return { organizationId: organization.id, jobIds };
  });
}

async function seedAgreement(
  personId: string,
): Promise<{ agreementId: string; threadId: string; jobId: string }> {
  const { threadId, jobId } = await seedConversation(personId, 30);
  const agreementId = await withDb(async (client) => {
    const row = (
      await client.query<{ id: string }>(
        `INSERT INTO agreements
           (organization_id, person_id, thread_id, origin, recorded_by_person_id, recorded_at)
         SELECT t.organization_id, $2, t.id, 'chat', p.person_id, now() - interval '1 hour'
           FROM threads t
           JOIN thread_participants p ON p.thread_id = t.id AND p.role = 'employer'
          WHERE t.id = $1 RETURNING id`,
        [threadId, personId],
      )
    ).rows[0];
    if (row === undefined) throw new Error("agreement seed failed");
    return row.id;
  });
  return { agreementId, threadId, jobId };
}

async function seedSlotDecision(
  personId: string,
  minutesAgo: number,
): Promise<{ candidacyId: string; slotId: string; jobId: string }> {
  return await withDb(async (client) => {
    const organization = (
      await client.query<{ id: string }>(
        "SELECT id FROM organizations ORDER BY created_at ASC LIMIT 1",
      )
    ).rows[0];
    if (organization === undefined) throw new Error("no organization seeded");
    const title = `Scheduling job ${randomUUID().slice(0, 8)}`;
    const jobId = await seedScenePublishedJob({
      organizationId: organization.id,
      title,
      description: `Join us as a ${title}.`,
      orgName: "Acme Inc.",
    });
    const requisition = (
      await client.query<{ id: string }>(
        `INSERT INTO requisitions (organization_id, job_id) VALUES ($1, $2) RETURNING id`,
        [organization.id, jobId],
      )
    ).rows[0];
    if (requisition === undefined) throw new Error("requisition seed failed");
    const candidacy = (
      await client.query<{ id: string }>(
        `INSERT INTO candidacies
           (organization_id, requisition_id, person_id, state, applied_at, state_changed_at)
         VALUES ($1, $2, $3, 'applied', now() - $4 * interval '1 minute', now() - $4 * interval '1 minute')
         RETURNING id`,
        [organization.id, requisition.id, personId, minutesAgo],
      )
    ).rows[0];
    if (candidacy === undefined) throw new Error("candidacy seed failed");
    const slot = (
      await client.query<{ id: string }>(
        `INSERT INTO interview_slots (organization_id, candidacy_id, starts_at, ends_at, status, created_at)
         VALUES ($1, $2, now() + interval '7 days', now() + interval '7 days 1 hour', 'proposed', now() - $3 * interval '1 minute')
         RETURNING id`,
        [organization.id, candidacy.id, minutesAgo],
      )
    ).rows[0];
    if (slot === undefined) throw new Error("slot seed failed");
    return { candidacyId: candidacy.id, slotId: slot.id, jobId };
  });
}

async function topicKinds(threadId: string): Promise<string[]> {
  return await withDb(async (client) =>
    (
      await client.query<{ kind: string }>(
        `SELECT kind FROM thread_topics WHERE thread_id = $1 ORDER BY opened_at, id`,
        [threadId],
      )
    ).rows.map((row) => row.kind),
  );
}

test("Cancel a confirmed interview from history and keep both records", async ({ page }) => {
  const email = await signIn(page);
  const person = await personByEmail(email);
  const seed = await seedSlotDecision(person.id, 30);
  // The person answered and the company confirmed: the confirmed slot's line.
  await withDb((client) =>
    client.query(
      `UPDATE interview_slots
          SET candidate_response = 'accepted', responded_at = now(), status = 'confirmed', confirmed_at = now()
        WHERE id = $1`,
      [seed.slotId],
    ),
  );

  await page.goto("/decisions?tab=log");
  await expectHydrated(page);
  const confirmedLine = page.getByTestId(`decided-record-${seed.slotId}`);
  await expect(confirmedLine).toContainText("Agreed on an interview slot with");
  await expect(page.getByTestId(`record-compensate-${seed.slotId}`)).toHaveCount(0);

  // Dismissing the prompt is pure UI state.
  await page.getByTestId(`record-cancel-${seed.slotId}`).click();
  await expect(page.getByTestId(`record-cancel-question-${seed.slotId}`)).toContainText(
    "it cannot be undone",
  );
  // The question carries the company's name: it folds inside the log (D-316).
  await expectTypedValuesFold(page, ["interview-cancel-question"], seed.slotId);
  await page.locator("[data-confirm-armed]").getByRole("button", { name: "Keep it" }).click();
  await expect(page.getByTestId(`record-cancel-question-${seed.slotId}`)).toHaveCount(0);

  // The cancel with the words: terminal, the title alone on the toast.
  await page.getByTestId(`record-cancel-${seed.slotId}`).click();
  await page.getByTestId(`record-cancel-note-${seed.slotId}`).fill("Saturday mornings");
  await page.getByTestId(`record-cancel-confirm-${seed.slotId}`).click();
  await expect(page.getByTestId("toast").filter({ hasText: "Interview cancelled." })).toBeVisible();
  await expect(page.getByTestId("toast-action")).toHaveCount(0);
  await expect(page.getByTestId(`decided-record-${seed.slotId}:cancelled`)).toContainText(
    "Cancelled the interview with",
  );
  await expect(page.getByTestId(`decided-record-${seed.slotId}`)).toContainText(
    "Agreed on an interview slot with",
  );
  await expect(page.getByTestId(`record-cancel-${seed.slotId}`)).toHaveCount(0);
  await expect(page.getByTestId(`record-started-${seed.slotId}`)).toHaveCount(0);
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
              `SELECT status, cancelled_by, candidate_availability_note AS note
                 FROM interview_slots WHERE id = $1`,
              [seed.slotId],
            )
          ).rows.map((row) => `${row.status}:${row.cancelled_by}:${row.note}`),
        )
      ).join(","),
    )
    .toBe("cancelled:candidate:Saturday mornings");
});

test("Job proposals arrive as matches and neither answer can be undone", async ({ page }) => {
  const email = await signIn(page);
  const person = await personByEmail(email);
  const { jobIds } = await seedProposal(person.id, ["SRE", "Platform"]);
  const [jobA, jobB] = jobIds as [string, string];

  // Home: one match card per proposed job, under Matched jobs — never an item of kind Proposal.
  await page.goto("/");
  await expect(page.getByTestId("home-kind-match")).toBeVisible();
  await expect(page.getByTestId("home-kind-count-match")).toHaveText("2");
  await expect(page.getByTestId("home-kind-proposal")).toHaveCount(0);
  for (const jobId of [jobA, jobB]) {
    await expect(page.getByTestId(`decision-card-match-${jobId}-proposal`)).toContainText(
      "A proposal from the company ·",
    );
  }
  await expect(page.getByTestId("shell-header")).toHaveAttribute("data-hydrated", "true");

  // Interested on job A's card: mutual on the spot — the mutual toast, no undo.
  const cardA = page.getByTestId(`decision-card-match-${jobA}`);
  await cardA.getByTestId("decision-match-interest").click();
  const mutualToast = page.getByTestId("toast");
  await expect(mutualToast).toContainText("Mutual interest with");
  await expect(mutualToast).toContainText("The chat opens.");
  await expect(page.getByTestId("toast-action")).toHaveCount(0);
  await expect(page.getByTestId(`decision-card-match-${jobA}-proposal`)).toHaveCount(0);
  // The pair's stream in order: the two offers, then the person's answer.
  await expect.poll(() => interestKinds(person.id)).toEqual(["offered", "offered", "interested"]);

  // Pass on job B's card: the person's pass on the proposal — no undo, nothing in the history.
  const cardB = page.getByTestId(`decision-card-match-${jobB}`);
  await cardB.getByTestId("decision-match-pass").click();
  await expect(page.getByTestId("toast").last()).toContainText("Passed:");
  await expect(page.getByTestId("toast-action")).toHaveCount(0);
  await expect(page.getByTestId("home-kind-match")).toHaveCount(0);
  await expect
    .poll(() => interestKinds(person.id))
    .toEqual(["offered", "offered", "interested", "passed"]);
  await page.goto("/decisions?tab=log");
  await expect(page.getByTestId("decisions-log")).toBeVisible();
  await expect(page.getByTestId("decisions-log").locator("li")).toHaveCount(1);
  await expect(page.getByTestId("decisions-log")).toContainText("Mutual interest with");
  await expect(page.getByTestId("decisions-log")).not.toContainText(/Pass/i);
  await page.goto("/decisions");
  await expect(page.getByTestId("decisions-empty")).toBeVisible();
});

/** The person's identity grants' triggers, oldest-first — the terms mutual's auto-open. */
async function consentGrantTriggers(personId: string): Promise<Array<string | null>> {
  return await withDb(async (client) =>
    (
      await client.query<{ grant_trigger: string | null }>(
        `SELECT grant_trigger FROM consent_records
          WHERE person_token = (SELECT subject_token FROM persons WHERE id = $1)
            AND kind = 'granted'
          ORDER BY occurred_at, created_at, id`,
        [personId],
      )
    ).rows.map((row) => row.grant_trigger),
  );
}

async function seedTermsProposal(
  personId: string,
): Promise<{ agreementId: string; organizationId: string }> {
  return await withDb(async (client) => {
    const organization = (
      await client.query<{ id: string }>(
        "SELECT id FROM organizations ORDER BY created_at ASC LIMIT 1",
      )
    ).rows[0];
    if (organization === undefined) throw new Error("no organization seeded");
    const employer = (
      await client.query<{ id: string }>(
        `INSERT INTO persons (name, resume) VALUES ('Hannah Reed', $1) RETURNING id`,
        [
          JSON.stringify({
            schemaVersion: CANDIDATE_PROFILE_VERSION,
            basics: { name: "Hannah Reed" },
          }),
        ],
      )
    ).rows[0];
    if (employer === undefined) throw new Error("employer seed failed");
    const row = (
      await client.query<{ id: string }>(
        `INSERT INTO agreements (organization_id, person_id, thread_id, origin, recorded_by_person_id, recorded_at)
         VALUES ($1, $2, NULL, 'proposal', $3, now()) RETURNING id`,
        [organization.id, personId, employer.id],
      )
    ).rows[0];
    if (row === undefined) throw new Error("terms proposal seed failed");
    return { agreementId: row.id, organizationId: organization.id };
  });
}

test("Accepting terms by keyboard opens a chat about those terms without a job", async ({
  page,
}) => {
  const email = await signIn(page);
  const person = await personByEmail(email);
  await seedTermsProposal(person.id);

  await page.goto("/");
  await expect(page.getByTestId("home-kind-proposal")).toBeVisible();
  await expect(page.getByTestId("home-kind-count-proposal")).toHaveText("1");
  await expect(page.getByTestId("decision-proposal-terms")).toBeVisible();
  await expect(page.getByTestId("decision-proposal-mutual-opens")).toHaveText(
    "If it becomes mutual, your name is disclosed.",
  );
  await expect(page.getByTestId("shell-header")).toHaveAttribute("data-hydrated", "true");

  // Interested: mutual with no job; the chat door appears, the item leaves the queue.
  expect(await consentGrantTriggers(person.id)).toEqual([]);
  // Pressed from the keyboard: the card stays, the two hands are
  // replaced by the answer's sentence, and that sentence takes the focus the
  // pressed hand held. The chat's door is the next Tab, and Enter opens it.
  await page.getByTestId("decision-proposal-interested-terms").focus();
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("toast")).toBeVisible();
  await expect(page.getByTestId("toast-action")).toHaveCount(0);
  await expect(page.getByTestId("decision-proposal-chat-terms")).toBeVisible();
  await expect(page.getByTestId("decision-proposal-answer-sentence")).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(page.getByTestId("decision-proposal-chat-terms")).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(/\/conversations\//);
  await expect(page.getByTestId("conversation-topic")).toContainText("Agreed terms");
  await expect(
    page.getByText("This agreement is independent of the terms of any job posting").first(),
  ).toBeVisible();
  await expect(page.getByText("The chat opened")).toHaveCount(0);
  await expect.poll(() => interestKinds(person.id)).toEqual([]);
  await expect.poll(() => consentGrantTriggers(person.id)).toEqual(["mutual_interest"]);

  await page.goto("/");
  await expect(page.getByTestId("home-kind-proposal")).toHaveCount(0);
  await page.goto("/decisions?tab=log");
  await expect(page.getByTestId("decisions-log")).toBeVisible();
  await expect(page.getByTestId("decisions-log").locator("li")).toHaveCount(1);
  await expect(page.getByTestId("decisions-log")).toContainText("Interested in");
  await expect(page.getByTestId("decisions-log")).toContainText(
    "proposal of terms independent of any job posting",
  );
  await expect(page.getByTestId("decisions-log")).not.toContainText(/Pass/i);
});

/**
 * One open request for a resume from the sole seeded organization, and one
 * pasted material on the person's shelf that can answer it: the decision card
 * then draws its picker with one option (D-331). No seeded person holds an
 * open material request, so the page below is the one place a lane draws it.
 */
async function seedMaterialRequestWithShelf(personId: string): Promise<{ materialId: string }> {
  return await withDb(async (client) => {
    const organization = (
      await client.query<{ id: string }>(
        "SELECT id FROM organizations ORDER BY created_at ASC LIMIT 1",
      )
    ).rows[0];
    if (organization === undefined) throw new Error("no organization seeded");
    const title = `Materials job ${randomUUID().slice(0, 8)}`;
    const jobId = await seedScenePublishedJob({
      organizationId: organization.id,
      title,
      description: `Join us as a ${title}.`,
      orgName: "Acme Inc.",
    });
    await client.query(
      `INSERT INTO material_requests (organization_id, job_id, person_id, origin, kind)
         VALUES ($1, $2, $3, 'adhoc', 'resume')`,
      [organization.id, jobId, personId],
    );
    const material = (
      await client.query<{ id: string }>(
        `INSERT INTO profile_import_sources (person_id, kind, ref, content, label, status)
           VALUES ($1, 'pasted_text', '', 'I designed and maintained the search infrastructure.', 'Work history (pasted)', 'drafted')
         RETURNING id`,
        [personId],
      )
    ).rows[0];
    if (material === undefined) throw new Error("material seed failed");
    return { materialId: material.id };
  });
}

test("Decisions keeps Home active in the four-link navigation", async ({ page }) => {
  const email = await signIn(page);
  const { materialId } = await seedMaterialRequestWithShelf((await personByEmail(email)).id);
  await page.goto("/decisions");
  const nav = page.getByTestId("shell-nav");
  await expect(nav.getByRole("link")).toHaveText(["Home", "Search", "Reports", "Profile"]);
  await expect(nav.getByRole("link", { name: "Home" })).toHaveAttribute("aria-current", "page");
  // The same page draws the request's card: an option's name folds beside its radio (D-331).
  await expectTypedValuesFold(page, ["decision-material-option-name"], materialId);
});

test("Answer ten decisions in one panel without a page transition", async ({ page, browser }) => {
  test.setTimeout(240_000);
  const email = await signIn(page);
  const person = await personByEmail(email);
  // Exactly ten slot decisions (one candidacy each, the sole organization):
  // the kind whose answer rides the panel — and a second company would break every staff suite's
  // "sole seeded organization" sign-in.
  for (let i = 0; i < 10; i += 1) {
    await seedSlotDecision(person.id, 60 - i);
  }

  await page.goto("/decisions");
  // The page opens on the first standing kind's tab: Pick a time, with its own count.
  await expect(page.getByTestId("decisions-tab-slot")).toHaveAttribute("aria-selected", "true");
  await expect(page.getByTestId("decisions-tab-slot")).toContainText("10");
  await expect(page.getByTestId("decisions-tab-log")).toBeVisible();
  await expectHydrated(page);
  await expectManualTabActivation(page, {
    first: "slot",
    second: "log",
    urlFor: (tab) => new RegExp(`/decisions\\?tab=${tab}$`),
  });
  await page.goto("/decisions?tab=slot");
  await expect(page.getByTestId("decisions-tab-slot")).toHaveAttribute("aria-selected", "true");
  await expect(page.getByTestId("pagination-range")).toContainText("10");
  await expect(page.getByTestId("decision-kind-chip")).toHaveCount(0);
  // The walk follows the VISIBLE row order — read it from the DOM instead of
  // assuming the read model's sort.
  const rowRefs = await page
    .getByTestId("decisions-queue")
    .locator('[data-testid^="decision-card-slot-"]')
    .evaluateAll((cards) =>
      cards.map((card) =>
        (card.getAttribute("data-testid") ?? "").replace("decision-card-slot-", ""),
      ),
    );
  expect(rowRefs).toHaveLength(10);

  // The scrim observer, installed BEFORE the walk: any true navigation from
  // here would (a) show navigation-progress (counted) and (b) reset this
  // page-scoped counter to undefined — both fail the final assertion. The
  // panel-pending observer rides along: the budget discipline means the
  // progress face NEVER appears across the loop.
  await page.evaluate(() => {
    (window as { __scrimCount?: number }).__scrimCount = 0;
    (window as { __pendingCount?: number }).__pendingCount = 0;
    const counts = (node: HTMLElement, selector: string) =>
      node.matches(selector) || node.querySelector(selector) !== null;
    const observer = new MutationObserver((records) => {
      for (const record of records) {
        for (const node of record.addedNodes) {
          if (!(node instanceof HTMLElement)) continue;
          if (counts(node, '[data-testid="navigation-progress"]')) {
            (window as { __scrimCount?: number }).__scrimCount =
              ((window as { __scrimCount?: number }).__scrimCount ?? 0) + 1;
          }
          if (counts(node, '[data-testid="panel-pending"]')) {
            (window as { __pendingCount?: number }).__pendingCount =
              ((window as { __pendingCount?: number }).__pendingCount ?? 0) + 1;
          }
        }
      }
    });
    observer.observe(document.body, { childList: true, subtree: true });
  });

  // The first door, keyboard-driven so it HOLDS focus (the closing Escape's
  // focus return then has its real anchor). It is the walk's one cold open:
  // made instant, so the pending counter measures the budget and not this
  // server's load.
  await expect(page.getByTestId("shell-header")).toHaveAttribute("data-hydrated", "true");
  const coldOpen = await prepareColdPanelOpen(
    page,
    `/decisions/slot/${rowRefs[0]}?_panel=1`,
    "routes/decision-detail",
  );
  await page.getByTestId("decision-detail-link").first().focus();
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("list-detail-panel")).toBeVisible();
  await expect(page.getByTestId("panel-body")).toHaveAttribute("aria-busy", "false");
  expect(await coldOpen.answered(), "the panel read the prepared /decisions/slot URL").toBe(true);
  // copy-free: Position of the first card in the seeded list.
  await expect(page.getByTestId("panel-position")).toHaveText("1/10");
  await expect(page.getByTestId("panel-sentence")).toHaveText(enDecisions.kind.slot);

  // The shared panel URL lands the same view in a fresh context.
  const sharedUrl = page.url();
  const landingContext = await browser.newContext({
    locale: "en-US",
    storageState: await page.context().storageState(),
  });
  const landing = await landingContext.newPage();
  await landing.goto(sharedUrl);
  await expect(landing.getByTestId("list-detail-panel")).toBeVisible();
  await expect(landing.getByTestId("panel-body")).toHaveAttribute("aria-busy", "false");
  // copy-free: Position of the first card in the seeded list.
  await expect(landing.getByTestId("panel-position")).toHaveText("1/10");
  await expect(landing.getByTestId("panel-sentence")).toHaveText(enDecisions.kind.slot);
  await expect(
    landing.getByTestId("list-detail-panel").getByTestId(`decision-card-slot-${rowRefs[0]}`),
  ).toBeVisible();
  await landingContext.close();

  // --- The ten-decision walk: decide in the panel, auto-advance, close. ----
  // The walk is warm; from here every resident read is slow, so a zero scrim
  // count means no decision's move waited on one.
  await expect(page.getByTestId("panel-body")).toHaveAttribute("data-walk-warm", "true");
  await delayResidentReads(page);
  const panel = page.getByTestId("list-detail-panel");
  for (const [i, ref] of rowRefs.entries()) {
    await expect(panel.getByTestId(`decision-card-slot-${ref}`)).toBeVisible();
    await expect(page.getByTestId("panel-body")).toHaveAttribute("data-walk-warm", "true");
    await panel.locator('[data-testid^="decision-slot-choose-"]').first().click();
    if (i < rowRefs.length - 1) {
      await expect(panel.getByTestId(`decision-card-slot-${rowRefs[i + 1]}`)).toBeVisible();
      await expect(page.getByTestId("panel-body")).toHaveAttribute("aria-busy", "false");
    }
  }
  await expect(page.getByTestId("list-detail-panel")).toHaveCount(0);
  await expect(page).not.toHaveURL(/panel=/);
  const scrimCount = await page.evaluate(() => (window as { __scrimCount?: number }).__scrimCount);
  const pendingCount = await page.evaluate(
    () => (window as { __pendingCount?: number }).__pendingCount,
  );
  // The empty tab stays open until the next visit, when the page shows its own empty state.
  await expect(page.getByTestId("decisions-tab-empty")).toBeVisible();
  await expect(page.getByTestId("decisions-tab-slot")).toBeVisible();
  await page.goto("/decisions");
  await expect(page.getByTestId("decisions-empty")).toBeVisible();
  await expect(page.getByTestId("decisions-tab-slot")).toHaveCount(0);

  // The flagship numbers were read before the reload: ZERO scrims, ZERO
  // budget confessions are asserted on the walk's own page below.
  expect(scrimCount).toBe(0);
  expect(pendingCount).toBe(0);

  // Ten real answers — one accepted slot per in-panel choice.
  await expect
    .poll(async () =>
      withDb(async (client) =>
        Number(
          (
            await client.query<{ count: string }>(
              `SELECT count(*) AS count FROM interview_slots s
                 JOIN candidacies c ON c.id = s.candidacy_id
                WHERE c.person_id = $1 AND s.candidate_response = 'accepted'`,
              [person.id],
            )
          ).rows[0]?.count,
        ),
      ),
    )
    .toBe(10);

  // The standalone deep link stays a full page: no panel, and deciding
  // returns to /decisions.
  const eleventh = await seedSlotDecision(person.id, 5);
  await page.goto(`/decisions/slot/${eleventh.candidacyId}`);
  await expect(page.getByTestId("decision-detail-title")).toBeVisible();
  await expect(page.getByTestId("list-detail-panel")).toHaveCount(0);
  await expect(page.getByTestId("shell-header")).toHaveAttribute("data-hydrated", "true");
  await page.getByTestId(`decision-slot-choose-${eleventh.slotId}`).click();
  await expect(page).toHaveURL((url) => url.pathname === "/decisions" && url.search === "");
});

test("Answer the next decision before the previous refresh finishes", async ({ page }) => {
  test.setTimeout(240_000);
  const email = await signIn(page);
  const person = await personByEmail(email);
  const seeded: Awaited<ReturnType<typeof seedSlotDecision>>[] = [];
  for (let i = 0; i < 10; i += 1) {
    seeded.push(await seedSlotDecision(person.id, 60 - i));
  }
  const chosenSlots: string[] = [];
  page.on("request", (request) => {
    if (request.method() !== "POST") return;
    const slot = new URLSearchParams(request.postData() ?? "").get("chooseSlotId");
    if (slot !== null) chosenSlots.push(slot);
  });

  await page.goto("/decisions");
  await expect(page.getByTestId("decisions-tab-slot")).toHaveAttribute("aria-selected", "true");
  await expect(page.getByTestId("decisions-tab-slot")).toContainText("10");
  const rowRefs = await page
    .getByTestId("decisions-queue")
    .locator('[data-testid^="decision-card-slot-"]')
    .evaluateAll((cards) =>
      cards.map((card) =>
        (card.getAttribute("data-testid") ?? "").replace("decision-card-slot-", ""),
      ),
    );
  expect(rowRefs).toHaveLength(10);

  // The scrim, pending and hold observers, installed BEFORE the walk. A true
  // navigation would reset the page-scoped counters to undefined — a failure.
  await page.evaluate(() => {
    const counters = window as {
      __scrimCount?: number;
      __pendingCount?: number;
      __heldCount?: number;
    };
    counters.__scrimCount = 0;
    counters.__pendingCount = 0;
    counters.__heldCount = 0;
    const counts = (node: HTMLElement, selector: string) =>
      node.matches(selector) || node.querySelector(selector) !== null;
    const observer = new MutationObserver((records) => {
      for (const record of records) {
        if (record.type === "attributes") {
          if ((record.target as HTMLElement).getAttribute("data-advance-held") === "true") {
            counters.__heldCount = (counters.__heldCount ?? 0) + 1;
          }
          continue;
        }
        for (const node of record.addedNodes) {
          if (!(node instanceof HTMLElement)) continue;
          if (counts(node, '[data-testid="navigation-progress"]')) {
            counters.__scrimCount = (counters.__scrimCount ?? 0) + 1;
          }
          if (counts(node, '[data-testid="panel-pending"]')) {
            counters.__pendingCount = (counters.__pendingCount ?? 0) + 1;
          }
        }
      }
    });
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["data-advance-held"],
    });
  });

  await expect(page.getByTestId("shell-header")).toHaveAttribute("data-hydrated", "true");
  const coldOpen = await prepareColdPanelOpen(
    page,
    `/decisions/slot/${rowRefs[0]}?_panel=1`,
    "routes/decision-detail",
  );
  await page.getByTestId("decision-detail-link").first().focus();
  await page.keyboard.press("Enter");
  const panel = page.getByTestId("list-detail-panel");
  await expect(panel).toBeVisible();
  await expect(page.getByTestId("panel-body")).toHaveAttribute("aria-busy", "false");
  expect(await coldOpen.answered(), "the panel read the prepared /decisions/slot URL").toBe(true);
  // copy-free: Position of the first card in the seeded list.
  await expect(page.getByTestId("panel-position")).toHaveText("1/10");

  // The walk is warm once; from here every resident read is slow, and no
  // press waits for the warm state again. `waitFor` fires on the mutation
  // that shows the card (an assertion's poll cadence would let the 300ms
  // refresh finish first and press a settled card instead).
  await expect(page.getByTestId("panel-body")).toHaveAttribute("data-walk-warm", "true");
  await delayResidentReads(page);
  for (const ref of rowRefs) {
    await panel.getByTestId(`decision-card-slot-${ref}`).waitFor();
    const position = await page.evaluate((selected) => {
      const rows = Array.from(
        document.querySelectorAll(
          '[data-testid="decisions-queue"] [data-testid^="decision-card-slot-"]',
        ),
      ).filter((row) => row.closest('[data-leaving="true"]') === null);
      return {
        actual: document.querySelector('[data-testid="panel-position"]')?.textContent,
        expected: `${rows.findIndex((row) => row.getAttribute("data-testid") === `decision-card-slot-${selected}`) + 1}/${rows.length}`,
      };
    }, ref);
    expect(position.actual).toBe(position.expected);
    await panel.locator('[data-testid^="decision-slot-choose-"]').first().click();
  }
  await expect(panel).toHaveCount(0);
  await expect(page).not.toHaveURL(/panel=/);
  const counters = await page.evaluate(() => {
    const w = window as { __scrimCount?: number; __pendingCount?: number; __heldCount?: number };
    return { scrim: w.__scrimCount, pending: w.__pendingCount, held: w.__heldCount };
  });
  console.log(
    `candidate walk (press without waiting): scrim=${counters.scrim} pending=${counters.pending} held=${counters.held}`,
  );
  expect(counters.scrim).toBe(0);
  expect(counters.pending).toBe(0);
  // The walk did press while a refresh was still out: some advance was held.
  expect(counters.held).toBeGreaterThan(0);
  await expect(page.getByTestId("decisions-tab-empty")).toBeVisible();
  expect(chosenSlots).toEqual(
    rowRefs.map((ref) => seeded.find((row) => row.candidacyId === ref)?.slotId),
  );

  // The exact ten seeded slots were accepted, each by its selected hand.
  await expect
    .poll(async () =>
      withDb(async (client) =>
        (
          await client.query<{ id: string }>(
            `SELECT s.id FROM interview_slots s
                 JOIN candidacies c ON c.id = s.candidacy_id
                WHERE c.person_id = $1 AND s.candidate_response = 'accepted'`,
            [person.id],
          )
        ).rows
          .map((row) => row.id)
          .sort(),
      ),
    )
    .toEqual(seeded.map((row) => row.slotId).sort());
});

test("Proceeding with an agreement changes the chat topic and adds a history entry", async ({
  page,
}) => {
  const email = await signIn(page);
  const person = await personByEmail(email);
  const { agreementId, threadId } = await seedAgreement(person.id);

  // Home bundles the record as ONE item in its own section, after proposals.
  await page.goto("/");
  await expect(page.getByTestId("home-kind-agreement")).toBeVisible();
  await expect(page.getByTestId("home-kind-count-agreement")).toHaveText("1");
  const card = page.getByTestId(`decision-card-agreement-${agreementId}`);
  await expect(card).toBeVisible();
  await expect(card.getByTestId("decision-agreement-recorded")).toHaveText(
    "The company recorded that terms were agreed independently of a job posting.",
  );
  await expect(card.getByTestId("decision-agreement-chat")).toHaveAttribute(
    "href",
    `/conversations/${threadId}`,
  );
  await expect(page.getByTestId("shell-header")).toHaveAttribute("data-hydrated", "true");

  // Proceed: the item leaves the queue — no undo toast (written once).
  await card.getByTestId("decision-agreement-proceed").click();
  await expect(page.getByTestId("toast")).toBeVisible();
  await expect(page.getByTestId("toast-action")).toHaveCount(0);
  await expect(page.getByTestId("home-kind-agreement")).toHaveCount(0);
  await expect.poll(() => topicKinds(threadId)).toEqual(["job", "agreement"]);

  // The chat's topic IS the agreement; history keeps one sentence.
  await page.goto(`/conversations/${threadId}`);
  // copy-free: The topic label includes the translated title.
  await expect(page.getByTestId("conversation-topic")).toHaveText("Topic: Agreed terms");
  await expect(page.getByTestId("conversation-messages")).toContainText(
    "You answered to proceed with the agreement. The topic became “Agreed terms”. This agreement is independent of the terms of any job posting.",
  );
  await expect(page.getByTestId("conversation-agreement-note")).toHaveCount(0);

  // The decided record: one line, the same sentence; the seat still resolves as the answered fold.
  await page.goto("/decisions?tab=log");
  await expect(page.getByTestId("decisions-log")).toBeVisible();
  await expect(page.getByTestId("decisions-log").locator("li")).toHaveCount(1);
  await expect(page.getByTestId("decisions-log")).toContainText("Proceeded with");
  await page.goto(`/decisions/agreement/${agreementId}`);
  await expect(page.getByTestId("decision-agreement-rail")).toContainText(
    "You answered to proceed with the agreement. The topic became “Agreed terms”.",
  );
  await expect(page.getByTestId("decision-agreement-proceed")).toHaveCount(0);
  await page.goto("/decisions");
  await expect(page.getByTestId("decisions-empty")).toBeVisible();
});

test("Choose an interview slot for agreed terms without a job", async ({ page }) => {
  const email = await signIn(page);
  const person = await personByEmail(email);
  const { agreementId, threadId } = await seedAgreement(person.id);
  // The person's proceed (the topic), then the company's slot on the seat the
  // agreement opened — {job_id: null, agreement_id}.
  const { candidacyId, slotId } = await withDb(async (client) => {
    await client.query(
      `UPDATE agreements SET answer = 'proceed', answered_at = now() - interval '30 minutes' WHERE id = $1`,
      [agreementId],
    );
    await client.query(
      `INSERT INTO thread_topics (organization_id, thread_id, kind, ref, opened_at)
       SELECT organization_id, id, 'agreement', $2, now() - interval '30 minutes' FROM threads WHERE id = $1`,
      [threadId, agreementId],
    );
    await client.query(
      `UPDATE threads SET subject_kind = 'agreement', subject_ref = $2 WHERE id = $1`,
      [threadId, agreementId],
    );
    const seat = (
      await client.query<{ id: string; organization_id: string }>(
        `INSERT INTO requisitions (organization_id, agreement_id)
         SELECT organization_id, id FROM agreements WHERE id = $1 RETURNING id, organization_id`,
        [agreementId],
      )
    ).rows[0];
    if (seat === undefined) throw new Error("seat seed failed");
    const candidacy = (
      await client.query<{ id: string }>(
        `INSERT INTO candidacies
           (organization_id, requisition_id, person_id, state, applied_at, state_changed_at)
         VALUES ($1, $2, $3, 'applied', now(), now()) RETURNING id`,
        [seat.organization_id, seat.id, person.id],
      )
    ).rows[0];
    if (candidacy === undefined) throw new Error("candidacy seed failed");
    const slot = (
      await client.query<{ id: string }>(
        `INSERT INTO interview_slots (organization_id, candidacy_id, starts_at, ends_at, status)
         VALUES ($1, $2, now() + interval '7 days', now() + interval '7 days 1 hour', 'proposed') RETURNING id`,
        [seat.organization_id, candidacy.id],
      )
    ).rows[0];
    if (slot === undefined) throw new Error("slot seed failed");
    return { candidacyId: candidacy.id, slotId: slot.id };
  });

  // The queue: one slot decision whose title position says Agreed terms.
  await page.goto("/decisions");
  const card = page.getByTestId(`decision-card-slot-${candidacyId}`);
  await expect(card).toBeVisible();
  await expect(card.getByTestId("decision-agreed-terms")).toHaveText("Agreed terms");
  // The chat rings the decision on the agreed-terms topic.
  await page.goto(`/conversations/${threadId}`);
  await expect(page.getByTestId("ring-slot")).toHaveAttribute(
    "href",
    `/decisions/slot/${candidacyId}`,
  );
  // The detail opens with no job and answers the slot.
  await page.goto(`/decisions/slot/${candidacyId}`);
  await expect(page.getByTestId("shell-header")).toHaveAttribute("data-hydrated", "true");
  await expect(page.getByTestId(`decision-slot-choose-${slotId}`)).toBeVisible();
  await page.getByTestId(`decision-slot-choose-${slotId}`).click();
  await expect(page.getByTestId("toast")).toBeVisible();
  await expect
    .poll(async () =>
      withDb(async (client) =>
        (
          await client.query<{ candidate_response: string | null }>(
            "SELECT candidate_response FROM interview_slots WHERE id = $1",
            [slotId],
          )
        ).rows.map((row) => row.candidate_response),
      ),
    )
    .toEqual(["accepted"]);
});

test("Withdrawing after an interview closes the process and records the decision", async ({
  page,
}) => {
  const email = await signIn(page);
  const person = await personByEmail(email);
  const { agreementId, threadId } = await seedAgreement(person.id);
  // The person's proceed (the topic — AFTER the chat's birth 30 minutes ago,
  // so the fold reads it as the current topic), the seat the agreement
  // opened, and ONE confirmed slot whose window already closed — the
  // interview happened.
  const { candidacyId, slotId } = await withDb(async (client) => {
    await client.query(
      `UPDATE agreements SET answer = 'proceed', answered_at = now() - interval '25 minutes' WHERE id = $1`,
      [agreementId],
    );
    await client.query(
      `INSERT INTO thread_topics (organization_id, thread_id, kind, ref, opened_at)
       SELECT organization_id, id, 'agreement', $2, now() - interval '25 minutes' FROM threads WHERE id = $1`,
      [threadId, agreementId],
    );
    await client.query(
      `UPDATE threads SET subject_kind = 'agreement', subject_ref = $2 WHERE id = $1`,
      [threadId, agreementId],
    );
    const seat = (
      await client.query<{ id: string; organization_id: string }>(
        `INSERT INTO requisitions (organization_id, agreement_id)
         SELECT organization_id, id FROM agreements WHERE id = $1 RETURNING id, organization_id`,
        [agreementId],
      )
    ).rows[0];
    if (seat === undefined) throw new Error("seat seed failed");
    const candidacy = (
      await client.query<{ id: string }>(
        `INSERT INTO candidacies
           (organization_id, requisition_id, person_id, state, applied_at, state_changed_at)
         VALUES ($1, $2, $3, 'applied', now() - interval '20 minutes', now() - interval '20 minutes')
         RETURNING id`,
        [seat.organization_id, seat.id, person.id],
      )
    ).rows[0];
    if (candidacy === undefined) throw new Error("candidacy seed failed");
    const slot = (
      await client.query<{ id: string }>(
        `INSERT INTO interview_slots
           (organization_id, candidacy_id, starts_at, ends_at, status, candidate_response, responded_at, confirmed_at)
         VALUES ($1, $2, now() - interval '15 minutes', now() - interval '5 minutes', 'confirmed', 'accepted',
                 now() - interval '18 minutes', now() - interval '17 minutes') RETURNING id`,
        [seat.organization_id, candidacy.id],
      )
    ).rows[0];
    if (slot === undefined) throw new Error("slot seed failed");
    return { candidacyId: candidacy.id, slotId: slot.id };
  });

  // The chat rings the continue decision on the agreed-terms topic and
  // places no hand of its own (D-060).
  await page.goto(`/conversations/${threadId}`);
  await expect(page.getByTestId("ring-continue")).toHaveAttribute(
    "href",
    `/decisions/continue/${candidacyId}`,
  );
  await expect(page.getByTestId("decision-continue-withdraw")).toHaveCount(0);
  // The home card's next step says to answer.
  await page.goto("/");
  await expect(page.getByTestId(`home-engagement-nextwhat-${agreementId}`)).toHaveText(
    "Answer whether to continue this selection process",
  );
  // The detail opens with no job and records the withdrawal behind a confirm.
  await page.goto(`/decisions/continue/${candidacyId}`);
  await expect(page.getByTestId("shell-header")).toHaveAttribute("data-hydrated", "true");
  await page.getByTestId("decision-continue-withdraw").click();
  await page.getByTestId("decision-continue-withdraw-confirm").click();
  await expect(page.getByTestId("toast")).toBeVisible();
  await expect(page.getByTestId("toast")).toContainText("This lands in your history.");
  // Intent, the terminal transition and the outcome record move together on
  // the seat that names the agreement and no job.
  await expect
    .poll(async () =>
      withDb(async (client) =>
        (
          await client.query<{ candidate_verdict: string | null; state: string }>(
            `SELECT s.candidate_verdict, c.state FROM interview_slots s
               JOIN candidacies c ON c.id = s.candidacy_id WHERE s.id = $1`,
            [slotId],
          )
        ).rows.map((row) => [row.candidate_verdict, row.state]),
      ),
    )
    .toEqual([["withdraw", "withdrawn"]]);
  const outcomes = await withDb(async (client) =>
    (
      await client.query<{ job_id: string | null; agreement_id: string | null }>(
        `SELECT job_id, agreement_id FROM match_outcomes WHERE agreement_id = $1`,
        [agreementId],
      )
    ).rows.map((row) => [row.job_id, row.agreement_id]),
  );
  expect(outcomes).toEqual([[null, agreementId]]);
  const transitionId = await withDb(async (client) => {
    const row = (
      await client.query<{ id: string }>(
        `SELECT id FROM candidacy_transitions WHERE candidacy_id = $1 AND to_state = 'withdrawn'`,
        [candidacyId],
      )
    ).rows[0];
    if (row === undefined) throw new Error("the withdrawal wrote no transition");
    return row.id;
  });
  await page.goto("/decisions?tab=log");
  const withdrawnLine = page.getByTestId(`decided-record-${transitionId}`);
  await expect(withdrawnLine).toContainText("Withdrew from selection with");
  await expect(withdrawnLine.getByTestId(`record-compensate-${transitionId}`)).toHaveCount(0);
  // Answered: the ring left the chat.
  await page.goto(`/conversations/${threadId}`);
  await expect(page.getByTestId("conversation-ring")).toBeVisible();
  await expect(page.getByTestId("ring-continue")).toHaveCount(0);
});

/** The page's address as `pathname?search` — pinned whole, so neither `/org/decisions` nor a stray `realm` passes. */
function addressOf(page: Page): string {
  const url = new URL(page.url());
  return `${url.pathname}${url.search}`;
}

test("With both sessions open, navigation stays on the candidate side", async ({ page }) => {
  const suffix = randomUUID().slice(0, 8);
  const email = await signInBoth(page, `realm-exits-${suffix}@example.com`, "Realm Exits");
  const person = await personByEmail(email);
  const { candidacyId: ref } = await seedSlotDecision(person.id, 30);

  await page.goto("/");
  await expect(page.getByTestId("home-candidate")).toBeVisible();
  await expectHydrated(page);
  await page.getByTestId("home-see-all").click();
  // The home shows the same card, so the address is awaited, not read off the card.
  await expect(page).toHaveURL((url) => url.pathname === "/decisions" && url.search === "");
  const card = page.getByTestId(`decision-card-slot-${ref}`);
  await expect(card).toBeVisible();
  await expect(page.getByTestId("home-staff")).toHaveCount(0);

  await expectHydrated(page);
  await page.getByTestId("decisions-tab-log").click();
  await expect(page.getByTestId("decisions-tab-log")).toHaveAttribute("aria-selected", "true");
  await expect(page).toHaveURL((url) => url.pathname === "/decisions" && url.search === "?tab=log");
  expect(addressOf(page)).toBe("/decisions?tab=log");
  await page.getByTestId("decisions-tab-slot").click();
  await expect(card).toBeVisible();
  expect(new URL(page.url()).pathname).toBe("/decisions");
  expect(new URL(page.url()).searchParams.has("realm")).toBe(false);

  // The panel READ is the candidate path's, so the body is the item, not a not-found —
  // and opening it changes the selection only, never the pathname.
  await card.getByTestId("decision-detail-link").click();
  await expect(page.getByTestId("list-detail-panel")).toBeVisible();
  await expect(page.getByTestId("panel-body")).toHaveAttribute("aria-busy", "false");
  await expect(page.getByTestId("panel-not-found")).toHaveCount(0);
  expect(new URL(page.url()).pathname).toBe("/decisions");
  expect(new URL(page.url()).searchParams.get("panel")).toBe(`slot:${ref}`);
  expect(new URL(page.url()).searchParams.has("realm")).toBe(false);

  await page.getByTestId("slide-over-expand").click();
  await expect(page).toHaveURL(
    (url) => url.pathname === `/decisions/slot/${ref}` && url.search === "",
  );
  await expect(page.getByTestId("decision-not-found")).toHaveCount(0);
  await expectHydrated(page);
  await page.getByTestId("back-to-decisions").click();
  await expect(page).toHaveURL((url) => url.pathname === "/decisions" && url.search === "");
  await expect(card).toBeVisible();
});

test("Switching tabs keeps the page usable while history loads", async ({ page }) => {
  test.setTimeout(180_000);
  const email = await signIn(page);
  const person = await personByEmail(email);
  await seedSlotDecision(person.id, 60);
  await page.goto("/decisions");
  await expect(page.getByTestId("decisions-tab-slot")).toHaveAttribute("aria-selected", "true");
  await expect(page.getByTestId("decisions-tab-log")).toBeVisible();
  await expectHydrated(page);
  await installTabMoveObservers(page);
  await delayTabReads(page);

  const decisionsUrl = (tail: string) =>
    new RegExp(`^https?://[^/]+/decisions${tail.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`);
  // The pressed tab's underline moves before the read returns (R3).
  await page.getByTestId("decisions-tab-log").click();
  await expect(page.getByTestId("decisions-tab-log")).toHaveAttribute("aria-selected", "true");
  await expect(page).toHaveURL(decisionsUrl("?tab=log"));
  await expect(page.getByTestId("decisions-tab-panel")).toHaveAttribute("aria-busy", "false");
  await page.getByTestId("decisions-tab-slot").click();
  await expect(page).toHaveURL(decisionsUrl("?tab=slot"));
  await expect(page.getByTestId("decisions-tab-panel")).toHaveAttribute("aria-busy", "false");
  await expect(page.getByTestId("decisions-queue")).toBeVisible();
  await page.getByTestId("decisions-tab-log").click();
  await expect(page).toHaveURL(decisionsUrl("?tab=log"));
  await expect(page.getByTestId("decisions-tab-panel")).toHaveAttribute("aria-busy", "false");

  const delayed = await readTabMoveCounts(page);
  expect(delayed).toBeDefined();
  expect(delayed?.scrims).toBe(0);
  expect(delayed?.busy).toBeGreaterThanOrEqual(3);
  expect(delayed?.pending).toBeGreaterThanOrEqual(1);
  expect(delayed?.disabledWhileBusy).toBe(0);
  await expect(page.getByTestId("tab-pending")).toHaveCount(0);
  await expect(page.locator('[role="tab"][disabled]')).toHaveCount(0);

  // The control round (AC8): the same switches with no delay show neither
  // the scrim nor the pending face.
  await undelayTabReads(page);
  await resetTabMoveCounts(page);
  await page.getByTestId("decisions-tab-slot").click();
  await expect(page).toHaveURL(decisionsUrl("?tab=slot"));
  await expect(page.getByTestId("decisions-tab-panel")).toHaveAttribute("aria-busy", "false");
  await expect(page.getByTestId("decisions-queue")).toBeVisible();
  await page.getByTestId("decisions-tab-log").click();
  await expect(page).toHaveURL(decisionsUrl("?tab=log"));
  await expect(page.getByTestId("decisions-tab-panel")).toHaveAttribute("aria-busy", "false");
  await page.getByTestId("decisions-tab-slot").click();
  await expect(page).toHaveURL(decisionsUrl("?tab=slot"));
  await expect(page.getByTestId("decisions-tab-slot")).toHaveAttribute("aria-selected", "true");
  await expect(page.getByTestId("decisions-tab-panel")).toHaveAttribute("aria-busy", "false");
  const undelayed = await readTabMoveCounts(page);
  expect(undelayed).toBeDefined();
  expect(undelayed?.scrims).toBe(0);
  expectNoPendingUnderBudget(undelayed);
  expect(undelayed?.disabledWhileBusy).toBe(0);
});

test("Closing the panel after the last answer returns focus to the tab panel", async ({ page }) => {
  test.setTimeout(120_000);
  const email = await signIn(page);
  const person = await personByEmail(email);
  const { slotId } = await seedSlotDecision(person.id, 30);

  await page.goto("/decisions?tab=slot");
  const cards = page.getByTestId("decisions-queue").locator('[data-testid^="decision-card-slot-"]');
  await expect(cards).toHaveCount(1);
  await expectHydrated(page);
  // Keyboard-driven, so the door HOLDS focus and the close returns to it.
  await cards.nth(0).getByTestId("decision-detail-link").focus();
  await page.keyboard.press("Enter");
  const panel = page.getByTestId("list-detail-panel");
  await expect(panel).toBeVisible();
  await expect(page.getByTestId("panel-body")).toHaveAttribute("aria-busy", "false");
  await panel.getByTestId(`decision-slot-choose-${slotId}`).focus();
  await page.keyboard.press("Enter");
  // The last answer closes the panel; the answered row leaves the list, and
  // the door that had the focus back leaves with it.
  await expect(panel).toHaveCount(0);
  await expect(cards).toHaveCount(0);
  // The tab panel is named by its tab (the kind and its count), so the place
  // is read and the next Tab enters what is left of the list, not the rail
  // (D-373).
  await expect(page.getByTestId("decisions-tab-panel")).toBeFocused();
});

test("Answering on a card moves focus to the tab panel before the next card", async ({ page }) => {
  test.setTimeout(120_000);
  const email = await signIn(page);
  const person = await personByEmail(email);
  await seedSlotDecision(person.id, 30);
  await seedSlotDecision(person.id, 20);

  await page.goto("/decisions?tab=slot");
  const cards = page.getByTestId("decisions-queue").locator('[data-testid^="decision-card-slot-"]');
  await expect(cards).toHaveCount(2);
  await expectHydrated(page);
  // No panel is opened: the answer is pressed on the card, and the pressed
  // button leaves the page with it.
  await cards.nth(0).locator('[data-testid^="decision-slot-choose-"]').first().focus();
  await page.keyboard.press("Enter");
  await expect(cards).toHaveCount(1);
  const tabPanel = page.getByTestId("decisions-tab-panel");
  await expect(tabPanel).toBeFocused();
  await page.keyboard.press("Tab");
  await expect
    .poll(() => cards.nth(0).evaluate((card) => card.contains(document.activeElement)))
    .toBe(true);
});

test("Closing before a refresh finishes keeps the answered row out of the list", async ({
  page,
}) => {
  test.setTimeout(120_000);
  const email = await signIn(page);
  const person = await personByEmail(email);
  for (let i = 0; i < 3; i += 1) await seedSlotDecision(person.id, 60 - i);

  await page.goto("/decisions?tab=slot");
  const cards = page.getByTestId("decisions-queue").locator('[data-testid^="decision-card-slot-"]');
  await expect(cards).toHaveCount(3);
  await expectHydrated(page);
  // The answer's own read of the list passes: the panel's move may wait for
  // it (D-128). The refresh asked after that move is the one held.
  const reads = await holdListReads(page, "/decisions", { letThrough: 1 });
  const face = await watchPanelFace(page);

  await cards.nth(0).getByTestId("decision-detail-link").focus();
  await page.keyboard.press("Enter");
  const panel = page.getByTestId("list-detail-panel");
  await expect(panel).toBeVisible();
  await expect(page.getByTestId("panel-body")).toHaveAttribute("aria-busy", "false");
  // From here the panel's own reads are slow too: a move that waited on one
  // of them would show the scrim.
  await delayResidentReads(page);
  const answered = await panel
    .locator('[data-testid^="decision-card-slot-"]')
    .first()
    .getAttribute("data-testid");
  if (answered === null) throw new Error("the opened card has no id");
  const startedAtAnswer = reads.started();
  await panel.locator('[data-testid^="decision-slot-choose-"]').first().click();
  // The next card is up: the answer came back and the panel moved on.
  await expect(panel.locator('[data-testid^="decision-card-slot-"]').first()).not.toHaveAttribute(
    "data-testid",
    answered,
  );
  // Two reads since the answer: the write's own re-read (dropped by the
  // panel's move, or delivered when that move waited for a read, D-128) and
  // the refresh the panel asked for after it — still out, held above, with
  // the next row's read out beside it.
  await expect.poll(() => [reads.started() - startedAtAnswer, reads.out()]).toEqual([2, 1]);
  await face.untilReadsAreOnTheirWayBack();
  const atClose = { started: reads.started() };
  const urlAtClose = page.url();
  await face.mark();
  // Esc is drawn at the press; the URL follows when the reads are back.
  await page.keyboard.press("Escape");
  await expect(panel).toHaveCount(0);
  expect(page.url()).toBe(urlAtClose);
  expect(await reads.scrims()).toBe(0);
  reads.release();

  // The answered row leaves: the refresh was not dropped by the close, so the
  // read that was out is the one that reaches its answer.
  await expect(page.getByTestId("decisions-queue").getByTestId(answered)).toHaveCount(0);
  await expect(cards).toHaveCount(2);
  await expect(page).not.toHaveURL(/[?&]panel=/);
  const closing = await face.landing("closed", null);
  expect(closing.faceAt).not.toBeNull();
  expect(closing.urlAt).not.toBeNull();
  expect(closing.faceAt as number).toBeLessThan(closing.urlAt as number);
  expect(closing.faceLeftAfter).toBe(false);
  // Nothing was asked again, so nothing was dropped: a refresh the hand had
  // cut would have been read once more (D-374). (How the read that was out
  // ENDED is not asked of the browser here: the URL's own move follows its
  // answer at once, and the browser can report an answered read whose
  // connection that move closed as failed.)
  await expect.poll(() => reads.out()).toBe(0);
  expect(reads.started()).toBe(atClose.started);
  await expect.poll(() => face.readsInFlight()).toBe(0);
  const accepted = await withDb(
    async (client) =>
      (
        await client.query<{ count: string }>(
          `SELECT count(*) AS count FROM interview_slots s
             JOIN candidacies c ON c.id = s.candidacy_id
            WHERE c.person_id = $1 AND s.candidate_response = 'accepted'`,
          [person.id],
        )
      ).rows[0]?.count,
  );
  expect(accepted).toBe("1");
  // Nothing is owed any more: the list is read no further, and the panel
  // stays closed.
  await page.waitForTimeout(2_500);
  expect(reads.started()).toBe(atClose.started);
  await expect(cards).toHaveCount(2);
  expect(await face.now()).toBe("closed");
  // The open, the answer's own move and the close: no scrim on any of them.
  expect(await reads.scrims()).toBe(0);
});

test("Reopening another row before the URL updates shows that row immediately", async ({
  page,
}) => {
  test.setTimeout(120_000);
  const email = await signIn(page);
  const person = await personByEmail(email);
  for (let i = 0; i < 4; i += 1) await seedSlotDecision(person.id, 60 - i);

  await page.goto("/decisions?tab=slot");
  const cards = page.getByTestId("decisions-queue").locator('[data-testid^="decision-card-slot-"]');
  await expect(cards).toHaveCount(4);
  await expectHydrated(page);
  // The answer's own read of the list passes: the panel's move may wait for
  // it (D-128). The refresh asked after that move is the one held.
  const reads = await holdListReads(page, "/decisions", { letThrough: 1 });
  const face = await watchPanelFace(page);

  await cards.nth(0).getByTestId("decision-detail-link").click();
  const panel = page.getByTestId("list-detail-panel");
  await expect(panel).toBeVisible();
  await expect(page.getByTestId("panel-body")).toHaveAttribute("aria-busy", "false");
  await delayResidentReads(page);
  const answered = await panel
    .locator('[data-testid^="decision-card-slot-"]')
    .first()
    .getAttribute("data-testid");
  if (answered === null) throw new Error("the opened card has no id");
  const startedAtAnswer = reads.started();
  await panel.locator('[data-testid^="decision-slot-choose-"]').first().click();
  await expect(panel.locator('[data-testid^="decision-card-slot-"]').first()).not.toHaveAttribute(
    "data-testid",
    answered,
  );
  await expect.poll(() => [reads.started() - startedAtAnswer, reads.out()]).toEqual([2, 1]);
  await face.untilReadsAreOnTheirWayBack();
  const atClose = { started: reads.started() };
  const urlAtClose = page.url();
  await page.keyboard.press("Escape");
  await expect(panel).toHaveCount(0);

  // The last row's door, pressed before the URL caught up with the close:
  // the panel draws that row at the press and keeps the move off the router,
  // so the refresh stands, nothing is asked again and no scrim shows. The row
  // is not the one beside the card the answer moved to: its read starts at
  // this press and comes back on its own, with the list's read still out.
  // (The answered row can still be on the page here: the list may already
  // have been read once, and a row that holds the focus leaves a beat later.)
  const rowIds = await cards.evaluateAll((rows) =>
    rows.map((row) => row.getAttribute("data-testid") ?? ""),
  );
  const openedId = rowIds.filter((id) => id !== answered).at(-1);
  if (openedId === undefined) throw new Error("no other row to open");
  await page
    .getByTestId("decisions-queue")
    .getByTestId(openedId)
    .getByTestId("decision-detail-link")
    .click();
  await expect(panel).toBeVisible();
  const openedRef = openedId.replace("decision-card-slot-", "");
  await expect(panel.getByTestId("slide-over-expand")).toHaveAttribute(
    "href",
    `/decisions/slot/${openedRef}`,
  );
  await expect(panel.getByTestId(openedId)).toHaveCount(1);
  expect(page.url()).toBe(urlAtClose);
  expect(reads.out()).toBe(1);
  expect(reads.started()).toBe(atClose.started);
  expect(await reads.scrims()).toBe(0);
  reads.release();

  await expect(page.getByTestId("decisions-queue").getByTestId(answered)).toHaveCount(0);
  await expect(cards).toHaveCount(3);
  await expect(panel.getByTestId(openedId)).toHaveCount(1);
  await expect(page).toHaveURL(new RegExp(`[?&]panel=slot(:|%3A)${openedRef}`));
  await expect.poll(() => reads.out()).toBe(0);
  await expect.poll(() => face.readsInFlight()).toBe(0);
  // Nothing is owed: the list is read no further.
  await page.waitForTimeout(2_500);
  expect(reads.started()).toBe(atClose.started);
  await expect(cards).toHaveCount(3);
  expect(await reads.scrims()).toBe(0);
});

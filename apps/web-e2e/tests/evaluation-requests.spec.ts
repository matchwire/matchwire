import enCommon from "../../web/app/locales/en/common.json" with { type: "json" };
import { randomUUID } from "node:crypto";
import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test } from "@playwright/test";
import { walkCutCardRead } from "../helpers/card-read-failed";
import { scenePersonByEmail, seedScenePublishedJob } from "../helpers/candidate-seed";
import { seedApplicationGrant, surfaceCandidate, withDb } from "../helpers/db";
import { expectHydrated } from "../helpers/hydration";
import { personByEmail, signInBoth, signInStaff } from "../helpers/session";
import {
  delayTabReads,
  expectNoPendingUnderBudget,
  installTabMoveObservers,
  readTabMoveCounts,
  resetTabMoveCounts,
  undelayTabReads,
} from "../helpers/tab-moves";
import { expectTypedValuesFold } from "../helpers/typed-value-fold";
import { CANDIDATE_PROFILE_VERSION } from "@matchwire/schema";

test.describe.configure({ mode: "serial" });

const suffix = randomUUID().slice(0, 8);
const requesterEmail = `eval-requester-${suffix}@example.com`;
const evaluatorEmail = `eval-evaluator-${suffix}@example.com`;

/** Serial-state carried across tests (fresh contexts per test). */
let organizationId = "";
let evaluatorPersonId = "";
let candidateA = "";
let candidateB = "";
let requestId = "";
/** The pasted material the team evaluation test shares with the organization, and its body. */
let sharedMaterialId = "";
const SHARED_MATERIAL_BODY = "Designed and ran the search platform.";

async function seedPerson(name: string, email: string): Promise<string> {
  return await withDb(async (client) => {
    const result = await client.query<{ id: string }>(
      `INSERT INTO persons (name, email, resume)
       VALUES ($1, $2, $3) RETURNING id`,
      [name, email, JSON.stringify({ schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name } })],
    );
    const id = result.rows[0]?.id;
    if (id === undefined) throw new Error("person seed failed");
    return id;
  });
}

/** Page-scoped scrim counter — a true navigation would reset it to undefined. */
async function armScrimCounter(page: Page): Promise<void> {
  await page.evaluate(() => {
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
}

async function signInRequester(page: Page): Promise<void> {
  // Full membership is sufficient to request and cancel. Avoid changing the
  // organization-wide admin set expected by later suites.
  await signInBoth(page, requesterEmail, "Eval Requester");
  const person = await personByEmail(requesterEmail);
  organizationId = person.organizationId;
}

test("a member composes an evaluation request in place on the room's rail; the sent tab shows the entry with 0/2 progress", async ({
  page,
}) => {
  test.setTimeout(240_000);
  await signInRequester(page);

  // Seed the limited evaluator before composition, then sign in with the same identity.
  evaluatorPersonId = await seedPerson("Eval Reviewer", evaluatorEmail);
  await withDb((client) =>
    client.query(
      `INSERT INTO org_memberships (organization_id, person_id, role, onboarded_at)
         VALUES ($1, $2, 'evaluator', now()) ON CONFLICT DO NOTHING`,
      [organizationId, evaluatorPersonId],
    ),
  );
  candidateA = await seedPerson("Alex Reed", `eval-candidate-a-${suffix}@example.com`);
  candidateB = await seedPerson("Jo Ellis", `eval-candidate-b-${suffix}@example.com`);
  // Evaluation follows an application in the shipped system, and applying
  // writes the full grant (ADR-0200): the fixture mirrors that.
  await withDb(async (client) => {
    await seedApplicationGrant(client, organizationId, candidateA);
    await seedApplicationGrant(client, organizationId, candidateB);
  });
  await seedScenePublishedJob({
    organizationId,
    title: `Eval Job ${suffix}`,
    description: "E2E evaluation request posting.",
  });
  // The room opens only for a candidate one of the organization's jobs drew.
  for (const personId of [candidateA, candidateB]) {
    await surfaceCandidate(organizationId, personId);
  }

  await page.goto(`/candidates/${candidateA}`);
  // copy-free: seeded display name.
  await expect(page.getByTestId("candidate-name")).toContainText("Alex Reed");
  await page.getByTestId("request-evaluation-toggle").click();
  await page.getByTestId("request-evaluator-select").selectOption(evaluatorPersonId);
  await page.getByTestId("request-job-select").selectOption({ label: `Eval Job ${suffix}` });
  const roomUrl = page.url();
  await armScrimCounter(page);
  await page.getByTestId("request-submit").click();

  await expect(page.getByTestId("pending-request-state")).toBeVisible();
  await expect(page.getByTestId("pending-request-chip")).toBeVisible();
  expect(page.url()).toBe(roomUrl);
  expect(await page.evaluate(() => (window as { __scrimCount?: number }).__scrimCount)).toBe(0);

  requestId = await withDb(
    async (client) =>
      (
        await client.query<{ id: string }>(
          `SELECT id FROM evaluation_requests
            WHERE organization_id = $1 AND evaluator_person_id = $2
            ORDER BY created_at DESC LIMIT 1`,
          [organizationId, evaluatorPersonId],
        )
      ).rows[0]?.id as string,
  );
  expect(requestId).toBeTruthy();

  // Add a second candidate to the same request so initial progress is zero of two.
  await withDb((client) =>
    client.query(
      `INSERT INTO evaluation_request_items (organization_id, request_id, person_id)
       VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`,
      [organizationId, requestId, candidateB],
    ),
  );
  await page.goto("/evaluation-requests?tab=sent");
  await expect(page.getByTestId(`request-entry-${requestId}`)).toBeVisible();
  // copy-free: progress includes the saved and requested counts.
  await expect(page.getByTestId(`request-progress-${requestId}`)).toHaveText("0/2 evaluated");
});

test("tabs remain interactive and show pending state before the URL changes during a 300 ms read delay", async ({
  page,
}) => {
  test.setTimeout(180_000);
  await signInRequester(page);
  // The requester has received nothing: the received lens is the empty face,
  // the sent lens the one request of the first journey — both inside the
  // same container.
  await page.goto("/evaluation-requests");
  await expect(page.getByTestId("tab-received")).toHaveAttribute("aria-current", "page");
  await expect(page.getByTestId("requests-empty")).toBeVisible();
  await expect(page.getByTestId("requests-lens")).toHaveAttribute("aria-busy", "false");
  await expectHydrated(page);
  await installTabMoveObservers(page, {
    busyTestId: "requests-lens",
    triggerSelector: '[data-testid="request-tabs"] a',
  });
  await delayTabReads(page);

  // The pressed pill's tint moves before the read returns.
  await page.getByTestId("tab-sent").click();
  await expect(page.getByTestId("tab-sent")).toHaveAttribute("aria-current", "page");
  await expect(page).toHaveURL(/\/evaluation-requests\?tab=sent$/);
  await expect(page.getByTestId("requests-lens")).toHaveAttribute("aria-busy", "false");
  await expect(page.getByTestId(`request-entry-${requestId}`)).toBeVisible();
  await page.getByTestId("tab-received").click();
  await expect(page.getByTestId("tab-received")).toHaveAttribute("aria-current", "page");
  await expect(page).toHaveURL(/\/evaluation-requests$/);
  await expect(page.getByTestId("requests-lens")).toHaveAttribute("aria-busy", "false");
  await expect(page.getByTestId("requests-empty")).toBeVisible();
  await page.getByTestId("tab-sent").click();
  await expect(page).toHaveURL(/\/evaluation-requests\?tab=sent$/);
  await expect(page.getByTestId("requests-lens")).toHaveAttribute("aria-busy", "false");
  await expect(page.getByTestId(`request-entry-${requestId}`)).toBeVisible();

  const delayed = await readTabMoveCounts(page);
  expect(delayed).toBeDefined();
  expect(delayed?.scrims).toBe(0);
  expect(delayed?.busy).toBeGreaterThanOrEqual(3);
  expect(delayed?.pending).toBeGreaterThanOrEqual(1);
  expect(delayed?.underlineFirst).toBeGreaterThanOrEqual(3);
  expect(delayed?.disabledWhileBusy).toBe(0);
  await expect(page.getByTestId("tab-pending")).toHaveCount(0);
  await expect(page.locator('[data-testid="request-tabs"] a[aria-busy]')).toHaveCount(0);

  // The control round: the same switches with no delay show neither the
  // scrim nor the pending face.
  await undelayTabReads(page);
  await resetTabMoveCounts(page);
  await page.getByTestId("tab-received").click();
  await expect(page).toHaveURL(/\/evaluation-requests$/);
  await expect(page.getByTestId("requests-lens")).toHaveAttribute("aria-busy", "false");
  await page.getByTestId("tab-sent").click();
  await expect(page).toHaveURL(/\/evaluation-requests\?tab=sent$/);
  await expect(page.getByTestId("requests-lens")).toHaveAttribute("aria-busy", "false");
  const undelayed = await readTabMoveCounts(page);
  expect(undelayed).toBeDefined();
  expect(undelayed?.scrims).toBe(0);
  expectNoPendingUnderBudget(undelayed);
  expect(undelayed?.disabledWhileBusy).toBe(0);
});

test("the old request-evaluation link opens the candidate room", async ({ page }) => {
  test.setTimeout(180_000);
  await signInRequester(page);

  // Browser navigation lands directly in the room — no copy about the move.
  await page.goto(`/candidates/${candidateA}/request-evaluation`);
  await expect(page).toHaveURL(new RegExp(`/candidates/${candidateA}$`));
  await expect(page.getByTestId("hands-card")).toBeVisible();
});

test("an empty save focuses the accessible error summary and links to Overall", async ({
  page,
}) => {
  test.setTimeout(180_000);
  await signInStaff(page, evaluatorEmail, "Eval Reviewer");
  await page.goto(`/evaluation-requests/${requestId}`);
  await expectHydrated(page);
  await expect(page.getByTestId(`evaluation-form-${candidateA}`)).toBeVisible();

  // Nothing picked, save: no POST (the chip stays), the card's summary says
  // how many and where, and holds focus on arrival.
  await page.getByTestId(`evaluation-save-${candidateA}`).click();
  const summary = page.getByTestId(`evaluation-error-summary-${candidateA}`);
  await expect(summary).toBeVisible();
  // copy-free: singular form for the one missing grade.
  await expect(summary).toContainText("1 field needs a correction");
  await expect(summary).toContainText("Overall");
  await expect(summary).toBeFocused();
  await expect(page.getByTestId(`evaluation-grade-error-${candidateA}`)).toBeVisible();
  await expect(page.getByTestId(`candidate-evaluated-${candidateA}`)).toHaveText("Not evaluated");
  // The item jumps to the group's first control.
  await summary.getByRole("link", { name: /Overall/ }).click();
  await expect(page.getByTestId(`evaluation-grade-s-${candidateA}`)).toBeFocused();
  // The error wiring is valid ARIA: the group is named and described, and no
  // attribute lands on a role that forbids it.
  const formAxe = await new AxeBuilder({ page })
    .withRules(["label", "aria-valid-attr", "aria-valid-attr-value", "aria-allowed-attr"])
    .analyze();
  expect(formAxe.violations).toEqual([]);
});

test("saving updates progress without moving the page or losing another card's draft", async ({
  page,
}) => {
  test.setTimeout(240_000);
  await signInStaff(page, evaluatorEmail, "Eval Reviewer");

  await page.goto("/evaluation-requests");
  // Received is default and lists requests addressed to this evaluator.
  await expect(page.getByTestId("tab-received")).toHaveAttribute("aria-current", "page");
  await expect(page.getByTestId(`request-entry-${requestId}`)).toBeVisible();

  await page.setViewportSize({ width: 1280, height: 480 });
  await page.getByTestId(`request-detail-link-${requestId}`).click();
  const detailUrl = new RegExp(`/evaluation-requests/${requestId}$`);
  await expect(page).toHaveURL(detailUrl);
  // copy-free: progress includes the saved and requested counts.
  await expect(page.getByTestId("request-progress")).toHaveText("0/2 evaluated");

  // Fill BEFORE the scroll baseline (fill/check may actuate-scroll); the
  // save below is a DOM click so the driver never moves the baseline.
  await page.getByTestId(`evaluation-grade-a-${candidateA}`).check();
  await page
    .getByTestId(`evaluation-note-${candidateA}`)
    .fill("Explains design decisions clearly.");
  // The OTHER card holds an in-progress draft that must survive the save.
  await page.getByTestId(`evaluation-note-${candidateB}`).fill("Draft evaluation note");

  const detailPanelPath = `/evaluation-requests/${requestId}/candidates/${candidateA}.data`;
  const typedNote = await page.getByTestId(`evaluation-note-${candidateA}`).inputValue();
  expect(typedNote).not.toBe("");
  const dataReads: string[] = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (request.method() === "GET" && url.pathname.endsWith(".data")) dataReads.push(url.pathname);
  });
  const detailPanel = page.getByTestId("evaluation-candidate-panel");
  await walkCutCardRead(page, {
    errors: enCommon.error,
    readPath: detailPanelPath,
    open: async () => {
      await page.getByTestId(`candidate-open-${candidateA}`).focus();
      await page.keyboard.press("Enter");
    },
    banner: "evaluation-candidate-read-failed",
    kept: async () => {
      await expect(detailPanel).toBeVisible();
      await expect(detailPanel.getByTestId("evaluation-candidate-title")).toHaveText(
        // copy-free: the title includes the seeded candidate name.
        "Details for Alex Reed",
      );
      await expect(detailPanel.getByTestId("evaluation-candidate-loading")).toHaveCount(0);
      await expect(detailPanel.getByTestId("evaluation-candidate-summary")).toHaveCount(0);
      await expect(page.getByTestId("shell-header")).toBeVisible();
      await expect(page).toHaveURL(new RegExp(`open=${candidateA}`));
    },
    contentShown: async () => {
      await expect(detailPanel.getByTestId("evaluation-candidate-summary")).toBeVisible();
      await expect(detailPanel.getByTestId("slide-over-close")).toBeFocused();
    },
  });
  await page.keyboard.press("Escape");
  await expect(detailPanel).toHaveCount(0);
  await expect(page).toHaveURL(detailUrl);
  await expect(page.getByTestId(`candidate-open-${candidateA}`)).toBeFocused();
  await expect(page.getByTestId(`evaluation-note-${candidateA}`)).toHaveValue(typedNote);
  await expect(page.getByTestId(`evaluation-note-${candidateB}`)).toHaveValue(
    "Draft evaluation note",
  );
  // The opening move and the closing move: the panel's reads, and no other.
  expect(dataReads.filter((path) => path !== detailPanelPath)).toEqual([]);
  const panelReadsBeforeSave = dataReads.filter((path) => path === detailPanelPath).length;
  await armScrimCounter(page);
  // A fixed offset well clear of the page end (the clamp discipline).
  await page.evaluate(() => window.scrollTo(0, 120));
  const baseline = await page.evaluate(() => window.scrollY);
  expect(baseline).toBeGreaterThan(0);
  const savedUrl = page.url();

  await page
    .getByTestId(`evaluation-save-${candidateA}`)
    .evaluate((el) => (el as HTMLElement).click());
  // The save answers in place: chip and progress flip through revalidation,
  // the toast confirms, and the `?saved=1` leg never navigates.
  await expect(page.getByTestId(`candidate-evaluated-${candidateA}`)).toHaveText("Evaluated");
  // copy-free: progress includes the saved and requested counts.
  await expect(page.getByTestId("request-progress")).toHaveText("1/2 evaluated");
  await expect(
    page.locator("[data-testid='toast']").filter({ hasText: "The evaluation was saved." }),
  ).toBeVisible();
  expect(page.url()).toBe(savedUrl);
  expect(await page.evaluate(() => window.scrollY)).toBe(baseline);
  // The other card's in-progress note kept its DOM value — no remount.
  await expect(page.getByTestId(`evaluation-note-${candidateB}`)).toHaveValue(
    "Draft evaluation note",
  );
  expect(await page.evaluate(() => (window as { __scrimCount?: number }).__scrimCount)).toBe(0);
  // The save re-read the page; the closed panel holds no read to go with it.
  expect(dataReads.length).toBeGreaterThan(panelReadsBeforeSave);
  expect(dataReads.filter((path) => path === detailPanelPath)).toHaveLength(panelReadsBeforeSave);
});

test("the details panel hides unavailable résumé requests", async ({ page }) => {
  test.setTimeout(180_000);
  await signInStaff(page, evaluatorEmail, "Eval Reviewer");
  await page.goto(`/evaluation-requests/${requestId}`);
  await page.getByTestId(`candidate-open-${candidateA}`).click();
  const panel = page.getByTestId("evaluation-candidate-panel");
  await expect(panel.getByTestId("slide-over-expand")).toHaveCount(0);
  await expect(panel.getByTestId("evaluation-candidate-no-materials")).toHaveText(
    "No résumé is available to view.",
  );
  // Without a candidacy the panel hides both the résumé request and the
  // suggestion that the requester can ask for it.
  await expect(panel.getByTestId("evaluation-candidate-request-resume")).toHaveCount(0);
  await expect(panel.getByTestId("evaluation-candidate-request-by-requester")).toHaveCount(0);

  // A direct link leaves no trigger to receive focus when the panel closes.
  await page.goto(`/evaluation-requests/${requestId}?open=${candidateA}`);
  await expect(panel.getByTestId("slide-over-close")).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(panel).toHaveCount(0);
  await expect(page.getByRole("heading", { level: 1 })).toBeFocused();
});

test("the requester sees the evaluator, grade and comment in the candidate room", async ({
  page,
}) => {
  test.setTimeout(180_000);
  await signInRequester(page);

  // One pasted material shared with the lane's organization (the row shapes of
  // `consent.spec.ts`'s seedOpenMaterial): the room and the panel draw a
  // materials row only for a shared one, and this journey's people hold none.
  const materialId = await withDb(async (client) => {
    const material = await client.query<{ id: string }>(
      `INSERT INTO profile_import_sources (person_id, kind, ref, content, label, status)
       VALUES ($1, 'pasted_text', '', $2, 'resume.txt', 'drafted')
       RETURNING id`,
      [candidateA, SHARED_MATERIAL_BODY],
    );
    const id = material.rows[0]?.id ?? "";
    await client.query(
      `INSERT INTO material_consent_records
         (provenance, occurred_at, person_token, material_id, kind, grantee_organization_id)
       SELECT 'provided', now(), subject_token, $2, 'company_granted', $3
         FROM persons WHERE id = $1`,
      [candidateA, id, organizationId],
    );
    return id;
  });
  sharedMaterialId = materialId;

  await page.goto(`/candidates/${candidateA}`);
  const row = page.getByTestId(`evaluation-rollup-row-${requestId}`);
  // copy-free: the evaluator's seeded display name and the comment typed on the evaluation page, not catalog copy
  await expect(row).toContainText("Eval Reviewer");
  await expect(row.getByTestId(`evaluation-rollup-grade-${requestId}`)).toHaveText(
    "A (want to meet)",
  );
  // copy-free: the comment the evaluator typed in the earlier journey (seed data, not catalog copy)
  await expect(row).toContainText("Explains design decisions clearly.");
  // The quick-evaluation hand still sits beneath the record — two facts, never merged.
  // Nothing is picked until a quick grade is saved (D-221): None is never the default.
  await expect(page.getByTestId("evaluation-form")).toBeVisible();
  await expect(page.getByTestId("evaluation-grade-none")).not.toBeChecked();
  await expect(
    page.locator('[data-testid="evaluation-form"] input[name="grade"]:checked'),
  ).toHaveCount(0);
  // The shared material's name folds beside its file mark (D-333).
  await expectTypedValuesFold(page, ["room-material-name"], materialId);

  // The request's page from the requester's seat: the saved evaluation as a
  // read-only card (D-322). This journey's job defines no aspects, so one
  // answered pair is planted in the shape a save writes.
  await withDb((client) =>
    client.query(
      `UPDATE evaluation_request_items SET aspect_answers = $3::jsonb
        WHERE request_id = $1 AND person_id = $2`,
      [
        requestId,
        candidateA,
        JSON.stringify([
          { aspect: "Interview impressions", type: "text", answer: "Explains the reasoning." },
        ]),
      ],
    ),
  );
  await page.goto(`/evaluation-requests/${requestId}`);
  const saved = page.getByTestId(`evaluation-readonly-${candidateA}`);
  await expect(saved).toContainText("A (want to meet)");
  // copy-free: the comment the evaluator typed in the earlier journey (seed data, not catalog copy)
  await expect(saved).toContainText("Explains design decisions clearly.");
  // copy-free: the aspect pair planted above (seed data, not catalog copy)
  await expect(saved.getByTestId("saved-evaluation-aspect")).toHaveText("Interview impressions");
  // copy-free: the answer of the pair planted above (seed data, not catalog copy)
  await expect(saved.getByTestId("saved-evaluation-answer")).toHaveText("Explains the reasoning.");
  await expect(page.getByTestId(`evaluation-form-${candidateA}`)).toHaveCount(0);
  await expectTypedValuesFold(page, ["saved-evaluation-aspect", "saved-evaluation-answer"]);

  // The same page's panel: one press opens it, and the same material's name
  // folds beside its two links (D-333).
  await page.getByTestId(`candidate-open-${candidateA}`).click();
  await expectTypedValuesFold(page, ["evaluation-panel-material-name"], materialId);
});

test("canceling on page two updates the row and preserves the page and scroll position", async ({
  page,
}) => {
  test.setTimeout(240_000);
  await signInRequester(page);

  // 25 filler sent requests push the target onto page 2 (page size 20) with
  // enough page-2 rows to scroll. Clones inherit newer created_at, so the
  // original request sorts last.
  await withDb(async (client) => {
    for (let i = 0; i < 25; i += 1) {
      const inserted = await client.query<{ id: string }>(
        `INSERT INTO evaluation_requests
           (organization_id, job_id, requester_person_id, evaluator_person_id)
         SELECT organization_id, job_id, requester_person_id, evaluator_person_id
           FROM evaluation_requests WHERE id = $1 RETURNING id`,
        [requestId],
      );
      await client.query(
        `INSERT INTO evaluation_request_items (organization_id, request_id, person_id)
         VALUES ($1, $2, $3)`,
        [organizationId, inserted.rows[0]?.id, candidateA],
      );
    }
  });

  await page.setViewportSize({ width: 1280, height: 480 });
  await page.goto("/evaluation-requests?tab=sent");
  await page
    .getByRole("navigation", { name: "Pagination" })
    .getByRole("link", { name: "2", exact: true })
    .click();
  await expect(page).toHaveURL(/page=2/);
  await expect(page.getByTestId(`request-entry-${requestId}`)).toBeVisible();

  await armScrimCounter(page);
  // A fixed offset well clear of the page end (the clamp discipline).
  await page.evaluate(() => window.scrollTo(0, 120));
  const baseline = await page.evaluate(() => window.scrollY);
  expect(baseline).toBeGreaterThan(0);
  const pagedUrl = page.url();

  // A DOM click — the driver's into-view scroll must not move the baseline.
  await page
    .getByTestId(`request-cancel-${requestId}`)
    .evaluate((el) => (el as HTMLElement).click());
  // The row flips through revalidation alone: status chip, no cancel button,
  // the toast confirms — and the page-2 URL survives byte-for-byte.
  await expect(page.getByTestId(`request-status-${requestId}`)).toHaveText("Canceled");
  await expect(page.getByTestId(`request-cancel-${requestId}`)).toHaveCount(0);
  await expect(
    page
      .locator("[data-testid='toast']")
      .filter({ hasText: "The evaluation request was canceled." }),
  ).toBeVisible();
  expect(page.url()).toBe(pagedUrl);
  expect(await page.evaluate(() => window.scrollY)).toBe(baseline);
  expect(await page.evaluate(() => (window as { __scrimCount?: number }).__scrimCount)).toBe(0);
});

test("an unrelated plain member gets the identical 404 on the detail deep link", async ({
  page,
}) => {
  test.setTimeout(180_000);
  await signInBoth(page, `eval-outsider-${suffix}@example.com`, "Eval Outsider");
  await page.goto(`/evaluation-requests/${requestId}`);
  await expect(page.getByRole("heading", { name: "Page not found" })).toBeVisible();
  // A nonexistent ID uses the same 404 without an existence oracle.
  await page.goto(`/evaluation-requests/${randomUUID()}`);
  await expect(page.getByRole("heading", { name: "Page not found" })).toBeVisible();
});

// ===== Evaluator-limited home and authorization =============================

test("the evaluator's 403 face is named in the tab and its way home opens", async ({ page }) => {
  test.setTimeout(180_000);
  await signInStaff(page, evaluatorEmail, "Eval Reviewer");

  // Every full-staff surface's gate is held by org-gate-coverage.test.ts; one
  // walk here reads the face itself.
  const response = await page.goto("/jobs");
  // The gate answers a document 403 rather than redirecting.
  expect(response?.status()).toBe(403);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("No access");
  await expect(page).toHaveTitle("No access — matchwire");
  // The shared seeded organization has no admin (org.spec owns that state),
  // so the face asks for the organization's admin in general terms.
  await expect(
    page.getByText("If you need to open it, ask your organization's admin."),
  ).toBeVisible();
  // The full-staff gate's sentence names the role, not the page.
  await expect(
    page.getByText(
      "This page is for the hiring team's members. An evaluator's access cannot open it.",
    ),
  ).toBeVisible();
  await expectHydrated(page);
  await page.getByRole("link", { name: "Back to home" }).click();
  await expect(page).toHaveURL(/\/org$/);
  const home = await page.reload();
  expect(home?.status()).toBe(200);

  await page.goto(`/evaluation-requests/${requestId}`);
  await page.getByTestId(`candidate-open-${candidateA}`).click();
  const panel = page.getByTestId("evaluation-candidate-panel");
  const openHref = await panel
    .getByTestId(`evaluation-candidate-material-open-${sharedMaterialId}`)
    .getAttribute("href");
  const downloadHref = await panel
    .getByTestId(`evaluation-candidate-material-download-${sharedMaterialId}`)
    .getAttribute("href");
  const opened = await page.request.get(openHref ?? "");
  expect(opened.status()).toBe(200);
  expect(await opened.text()).toBe(SHARED_MATERIAL_BODY);
  expect(opened.headers()["content-disposition"]).toBeUndefined();
  const downloaded = await page.request.get(downloadHref ?? "");
  expect(downloaded.status()).toBe(200);
  expect(await downloaded.text()).toBe(SHARED_MATERIAL_BODY);
  expect(downloaded.headers()["content-disposition"]).toMatch(/^attachment/);
  // The hiring-team address of the same material stays behind the same gate as the pages above.
  const hiringTeam = await page.request.get(
    `/candidates/${candidateA}/materials/${sharedMaterialId}/open`,
  );
  expect(hiringTeam.status()).toBe(403);
});

test("evaluators cannot see history or its names even through a direct log link", async ({
  page,
}) => {
  test.setTimeout(180_000);
  // One shared-record row by the requester (a member) about a person who is
  // on none of the evaluator's requests — the evaluator's own evaluate cards
  // legitimately print THEIR candidates' names, so the record's subject must
  // be someone else for the absence below to mean anything. The job is a
  // fresh id, the integration suite's shape (an unknown job hides nothing),
  // and the instant sits ahead of every other suite's record so the row
  // leads the member's first page.
  const subjectEmail = `eval-record-subject-${suffix}@example.com`;
  await seedPerson("Log Subject", subjectEmail);
  const subject = await scenePersonByEmail(subjectEmail);
  const requester = await scenePersonByEmail(requesterEmail);
  await withDb(async (client) => {
    await seedApplicationGrant(client, organizationId, subject.id);
    await client.query(
      `INSERT INTO candidacy_transitions
         (organization_id, provenance, occurred_at, candidacy_id, subject_token, job_id,
          from_state, to_state, actor_token)
       VALUES ($1, 'provided', now() + interval '1 hour', gen_random_uuid(), $2, gen_random_uuid(),
               'applied', 'screening_passed', $3)`,
      [organizationId, subject.subjectToken, requester.subjectToken],
    );
  });

  // The positive control: the member's page prints the row with the names.
  await signInRequester(page);
  await page.goto("/org/decisions?tab=log");
  // copy-free: the seeded record subject's display name (seed data, not catalog copy)
  await expect(page.getByTestId("decisions-log")).toContainText("Log Subject");
  // copy-free: seeded display name.
  await expect(page.getByTestId("decisions-log")).toContainText("Eval Requester");
  await expect(page.getByTestId("decisions-rail")).toBeVisible();

  // The evaluator's page: no history face, no names.
  await page.context().clearCookies();
  await signInStaff(page, evaluatorEmail, "Eval Reviewer");
  await page.goto("/org/decisions");
  await expect(page.locator("html")).toHaveAttribute("lang", "en");
  await expect(page.getByTestId("shell-header")).toBeVisible();
  await expect(page.getByTestId("decisions-tab-log")).toHaveCount(0);
  await expect(page.getByTestId("decisions-rail")).toHaveCount(0);
  const main = page.getByRole("main");
  // copy-free: seeded display name.
  await expect(main).not.toContainText("Eval Requester");
  // copy-free: the seeded record subject's display name (seed data, not catalog copy)
  await expect(main).not.toContainText("Log Subject");

  // `?tab=log` is a stray value for the evaluator: the URL stays, the log
  // never renders, and the default tab (or the empty state) stands.
  await page.goto("/org/decisions?tab=log");
  await expect(page).toHaveURL(/\/org\/decisions\?tab=log$/);
  await expect(page.getByTestId("decisions-log")).toHaveCount(0);
  await expect(page.getByTestId("decisions-tab-log")).toHaveCount(0);
  await expect(
    page.getByTestId("decisions-tab-evaluate").or(page.getByTestId("decisions-empty")),
  ).toBeVisible();
});

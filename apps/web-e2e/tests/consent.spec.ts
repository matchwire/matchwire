import { randomUUID } from "node:crypto";
import { expect, type Page, test } from "@playwright/test";
import { seedScenePublishedJob } from "../helpers/candidate-seed";
import { withDb } from "../helpers/db";
import { collectPageMetrics, pageOverflowPx, TEXT_SPACING_CSS } from "../helpers/reflow-geometry";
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

/**
 * Candidates choose when to share, see which companies have access, review
 * their full record and exclude companies from matching. A live share ends
 * on a timer. Saving a policy shows a toast without changing the URL or
 * displaying a navigation overlay.
 */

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

/** Seed a second organization directly (the grantee — org creation UI is out of scope). */
async function seedOrganization(name: string): Promise<string> {
  return await withDb(async (client) => {
    const result = await client.query<{ id: string }>(
      "INSERT INTO organizations (name) VALUES ($1) RETURNING id",
      [name],
    );
    const id = result.rows[0]?.id;
    if (id === undefined) throw new Error("organization seed failed");
    return id;
  });
}

/** Seed the full grant an application writes because disclosure starts in a relationship. */
async function seedFullGrant(personId: string, granteeOrganizationId: string): Promise<void> {
  await withDb(async (client) => {
    await client.query(
      `INSERT INTO consent_records
         (provenance, occurred_at, person_token, grantee_organization_id, kind, level)
       SELECT 'provided', now(), subject_token, $2, 'granted', 'full'
         FROM persons WHERE id = $1`,
      [personId, granteeOrganizationId],
    );
  });
}

/**
 * A material (an uploaded file) whose gate opens to the grantee: the
 * `company_granted` row over the standing full-level consent (the R3
 * floor). The label is a file name of unbounded length — the chip that has
 * to wrap.
 */
async function seedOpenMaterial(
  personId: string,
  granteeOrganizationId: string,
  label: string,
): Promise<string> {
  return await withDb(async (client) => {
    const material = await client.query<{ id: string }>(
      `INSERT INTO profile_import_sources (person_id, kind, ref, label, status)
       VALUES ($1, 'file_document', 'imports/e2e/consent-material.pdf', $2, 'drafted')
       RETURNING id`,
      [personId, label],
    );
    const materialId = material.rows[0]?.id;
    if (materialId === undefined) throw new Error("material seed failed");
    await client.query(
      `INSERT INTO material_consent_records
         (provenance, occurred_at, person_token, material_id, kind, grantee_organization_id)
       SELECT 'provided', now(), subject_token, $2, 'company_granted', $3
         FROM persons WHERE id = $1`,
      [personId, materialId, granteeOrganizationId],
    );
    return materialId;
  });
}

async function seedPrivateMaterial(personId: string, label: string): Promise<string> {
  return await withDb(async (client) => {
    const material = await client.query<{ id: string }>(
      `INSERT INTO profile_import_sources (person_id, kind, ref, label, status)
       VALUES ($1, 'file_document', 'imports/e2e/consent-private-material.pdf', $2, 'drafted')
       RETURNING id`,
      [personId, label],
    );
    const materialId = material.rows[0]?.id;
    if (materialId === undefined) throw new Error("material seed failed");
    return materialId;
  });
}

/** The material's own stream rows (kind, policy) plus the person's receipt count. */
async function materialWrites(
  personId: string,
  materialId: string,
): Promise<{ stream: Array<[string, string | null]>; receipts: number }> {
  return await withDb(async (client) => {
    const stream = await client.query<{ kind: string; policy: string | null }>(
      `SELECT kind, policy FROM material_consent_records
        WHERE material_id = $1 ORDER BY occurred_at`,
      [materialId],
    );
    const receipts = await client.query<{ count: string }>(
      `SELECT count(*) AS count FROM disclosure_events d
         JOIN persons p ON p.subject_token = d.person_token
        WHERE p.id = $1`,
      [personId],
    );
    return {
      stream: stream.rows.map((row) => [row.kind, row.policy]),
      receipts: Number(receipts.rows[0]?.count ?? "0"),
    };
  });
}

/**
 * An ACTIVE candidacy at the grantee, written as rows rather than through
 * the choke points: the seed's chokes also emit append-only capture rows (interests,
 * candidacy_transitions, notification_deliveries) bound to the organization
 * by non-cascading FKs, which no later project's `DELETE FROM organizations`
 * sweep could clear. Requisition + candidacy both cascade from the job.
 */
async function seedActiveCandidacy(
  personId: string,
  organizationId: string,
  jobId: string,
): Promise<void> {
  await withDb(async (client) => {
    const requisition = await client.query<{ id: string }>(
      `INSERT INTO requisitions (organization_id, job_id) VALUES ($1, $2) RETURNING id`,
      [organizationId, jobId],
    );
    const requisitionId = requisition.rows[0]?.id;
    if (requisitionId === undefined) throw new Error("requisition seed failed");
    await client.query(
      `INSERT INTO candidacies
         (organization_id, requisition_id, person_id, state, applied_at, state_changed_at)
       VALUES ($1, $2, $3, 'applied', now(), now())`,
      [organizationId, requisitionId, personId],
    );
  });
}

/** An email contact share to the grantee (value-free — the chip names the item only). */
async function seedContactShare(personId: string, granteeOrganizationId: string): Promise<void> {
  await withDb(async (client) => {
    await client.query(
      `INSERT INTO contact_share_records
         (provenance, occurred_at, person_token, grantee_organization_id, subject, grant_trigger)
       SELECT 'provided', now(), subject_token, $2, 'email', 'application'
         FROM persons WHERE id = $1`,
      [personId, granteeOrganizationId],
    );
  });
}

interface RowBoxes {
  rowRight: number;
  /** The three grid cells' boxes in DOM order: company, shared information and active applications. */
  cells: DOMRect[];
  chips: DOMRect[];
  links: DOMRect[];
  /** Every (chip or company name) × link pair whose boxes intersect. */
  overlaps: string[];
  /** Elements whose right edge passes the row's. */
  spills: string[];
  /** Chips whose words are wider than the chip: a name drawn past its own pill. */
  unfit: string[];
}

/** Real-DOM boxes of one ② row — measured in the page, judged in the test. */
async function measureSharedRow(page: Page, organizationId: string): Promise<RowBoxes> {
  return await page.evaluate((orgId) => {
    const row = document.querySelector<HTMLElement>(`[data-testid="shared-company-${orgId}"]`);
    if (row === null) throw new Error(`row ${orgId} missing`);
    const rect = (el: Element): DOMRect => el.getBoundingClientRect();
    const hits = (a: DOMRect, b: DOMRect): boolean =>
      a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
    const label = (el: Element): string => el.textContent?.trim() ?? "";
    const cells = [...row.children];
    const name = cells[0];
    if (name === undefined) throw new Error("row has no company cell");
    const chips = [
      ...row.querySelectorAll(
        '[data-testid^="shared-name-chip-"],[data-testid^="shared-contact-chip-"],[data-testid^="shared-material-chip-"]',
      ),
    ];
    const links = [...row.querySelectorAll('[data-testid^="shared-candidacy-link-"]')];
    const overlaps: string[] = [];
    for (const link of links) {
      for (const chip of chips) {
        if (hits(rect(chip), rect(link))) overlaps.push(`${label(chip)} × ${label(link)}`);
      }
      if (hits(rect(name), rect(link))) overlaps.push(`${label(name)} × ${label(link)}`);
    }
    const rowRight = rect(row).right;
    const spills = [...chips, ...links, name]
      .filter((el) => rect(el).right > rowRight + 0.5)
      .map(label);
    // A chip's box stops at its column (`max-w-full`), so a name that cannot
    // break leaves the box without moving it: read the content, not the box.
    const unfit = chips.filter((chip) => chip.scrollWidth > chip.clientWidth + 1).map(label);
    return {
      rowRight,
      cells: cells.map(rect),
      chips: chips.map(rect),
      links: links.map(rect),
      overlaps,
      spills,
      unfit,
    };
  }, organizationId);
}

interface LedgerReading {
  /** Every row's words, in the order the list draws them. */
  rows: string[];
  /** Rows whose words are wider than the row: `<text> +<px>`. */
  unfit: string[];
  /** How far the document passes its scrollport, in CSS px. */
  pageOverflow: number;
}

/**
 * The record's rows as the browser laid them out: a row holds a sentence with
 * a material's name in it, and a name with no break in it stays inside the
 * row only by breaking anywhere. A row's box stops at its card, so the words
 * leave the box without moving it: read the content, not the box.
 */
async function measureLedgerRows(page: Page, listTestId: string): Promise<LedgerReading> {
  const rows = await page.evaluate((testId) => {
    const items = [...document.querySelectorAll<HTMLElement>(`[data-testid="${testId}"] li`)];
    // A row that is not drawn has no width to pass: it reads as unfit, never as fitting.
    return items.map((item) => ({
      text: item.textContent?.trim() ?? "",
      over: item.clientWidth > 0 ? item.scrollWidth - item.clientWidth : Number.POSITIVE_INFINITY,
    }));
  }, listTestId);
  return {
    rows: rows.map((row) => row.text),
    unfit: rows.filter((row) => row.over > 1).map((row) => `${row.text} +${String(row.over)}`),
    pageOverflow: pageOverflowPx(await page.evaluate(collectPageMetrics)),
  };
}

/** The person's ACTIVE refusal rows — row id + bound org (null on a name-only row). */
async function activeRefusals(
  personId: string,
): Promise<Array<{ id: string; refusedOrgId: string | null }>> {
  return await withDb(async (client) =>
    (
      await client.query<{ id: string; refused_org_id: string | null }>(
        `SELECT id, refused_org_id FROM candidate_refusals
          WHERE person_id = $1 AND revoked_at IS NULL`,
        [personId],
      )
    ).rows.map((row) => ({ id: row.id, refusedOrgId: row.refused_org_id })),
  );
}

/** The person's consent rows, oldest-first (append order). */
async function consentEvents(personId: string): Promise<Array<[string, string | null]>> {
  return await withDb(async (client) =>
    (
      await client.query<{ kind: string; level: string | null }>(
        `SELECT kind, level FROM consent_records
          WHERE person_token = (SELECT subject_token FROM persons WHERE id = $1)
          ORDER BY occurred_at, created_at, id`,
        [personId],
      )
    ).rows.map((row) => [row.kind, row.level]),
  );
}

test("privacy journey: live shares without row actions, the full record and excluded companies", async ({
  page,
}) => {
  test.setTimeout(180_000);
  const suffix = randomUUID().slice(0, 8);
  const candidateEmail = `consent-${suffix}@example.com`;
  const orgName = `Consent Grantee ${suffix}`;

  // Retry determinism: sweep our own leftover grantee orgs from failed
  // earlier attempts BEFORE signing in, so the spec's org-count-sensitive
  // assertions start from the harness baseline; consent rows are
  // append-only (TRUNCATE is the only reset, the harness posture).
  await withDb(async (client) => {
    // CASCADE sweeps the referencing chain (disclosure_events,
    // notification_deliveries) — nothing after this project asserts on rows
    // this sweep removes; the deletion project seeds its own rows.
    // contact_share_records / material_consent_records are the overlap leg's
    // grant-only ledgers: append-only (DELETE is refused) and FK-bound to the
    // grantee org, so the same TRUNCATE-only reset applies.
    await client.query(
      "TRUNCATE consent_records, contact_share_records, material_consent_records CASCADE",
    );
    // Leftover refusal rows would FK-block the grantee-org sweep below.
    await client.query("TRUNCATE candidate_refusals");
    await client.query("DELETE FROM organizations WHERE name LIKE 'Consent Grantee %'");
  });

  // Sign in before adding a second organization. Projects that depend on
  // a single organization run earlier. Only mutual-band, decisions-match
  // and deletion follow this project in the same column.
  await signIn(page, candidateEmail, "Consent Candidate");
  const candidate = await personByEmail(candidateEmail);
  const granteeId = await seedOrganization(orgName);

  // Privacy settings before any sharing.
  await page.goto("/privacy");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Privacy");
  // The name row starts at the default stage even without materials (D-113).
  await expect(page.getByTestId("privacy-identity-row")).toBeVisible();
  await expect(page.getByTestId("privacy-identity-policy")).toHaveValue("on_match");
  // Email sharing starts at scheduling by default (D-005). A missing phone number has no row (D-014).
  await expect(page.getByTestId("privacy-email-row")).toBeVisible();
  await expect(page.getByTestId("privacy-email-policy")).toHaveValue("on_scheduling");
  await expect(page.getByTestId("privacy-phone-row")).toHaveCount(0);
  // No material yet: no material row.
  await expect(page.getByTestId(/^privacy-material-/)).toHaveCount(0);
  // ② empty state: fact + promise, and the record rail's own empty line.
  await expect(page.getByTestId("shared-companies-empty")).toBeVisible();
  await expect(page.getByTestId("shared-companies-empty")).toContainText("Nothing here yet.");
  await expect(page.getByTestId("privacy-record-empty")).toBeVisible();
  await expect(page.getByTestId("privacy-rail-auto-shared")).toContainText("After mutual interest");
  await expect(page.getByTestId("privacy-rail-auto-shared")).toContainText("Name");

  // --- A live share appears as ②'s row (seeded the way applications write) --
  await seedFullGrant(candidate.id, granteeId);
  await page.goto("/privacy");
  await expect(page.getByTestId(`shared-company-${granteeId}`)).toBeVisible();
  await expect(page.getByTestId(`shared-company-${granteeId}`)).toContainText(orgName);
  await expect(page.getByTestId(`shared-name-chip-${granteeId}`)).toHaveText("Name");
  // copy-free: the catalog selects the singular form and inserts the company count.
  await expect(page.getByTestId("shared-companies-count")).toHaveText("1 company");
  // The record rail carries the grant's receipt.
  await expect(page.getByTestId("consent-history-item")).toHaveCount(1);

  // The fetcher rail needs hydration; a pre-hydration submit would navigate.
  await expect(page.getByTestId("shell-header")).toHaveAttribute("data-hydrated", "true");
  await armScrimCounter(page);

  await expect(page.getByTestId(`shared-grace-${granteeId}`)).toHaveCount(0);
  // Nothing was written by walking the section — the grant stands alone.
  expect(await consentEvents(candidate.id)).toEqual([["granted", "full"]]);

  // Changing when to share the name saves immediately without a confirmation or overlay (D-113).
  const identityUrl = page.url();
  const identitySelect = page.getByTestId("privacy-identity-policy");
  await expect(page.getByTestId("privacy-identity-row").getByRole("button")).toHaveCount(0);
  await identitySelect.selectOption("on_interview_passed");
  await expect(page.getByTestId("toast").filter({ hasText: "Saved." })).toBeVisible();
  await expect(identitySelect).toHaveValue("on_interview_passed");
  expect(page.url()).toBe(identityUrl);
  expect(await page.evaluate(() => (window as { __scrimCount?: number }).__scrimCount)).toBe(0);
  // The sidebar shows the new sharing stage for the name.
  await expect(page.getByTestId("privacy-rail-auto-shared")).toContainText(
    "After a passed interview",
  );
  // A policy change is no record row (D-046).
  await expect(page.getByTestId("consent-history-item")).toHaveCount(1);
  // Close the toast so the material row's own toast below is unambiguous.
  await page.getByTestId("toast").getByRole("button").first().click();
  await expect(page.getByTestId("toast")).toHaveCount(0);

  // Changing the material policy saves immediately without adding to the record.
  // copy-free: the candidate supplies this file name.
  const privateLabel = "Portfolio.pdf";
  const privateMaterialId = await seedPrivateMaterial(candidate.id, privateLabel);
  await page.goto("/privacy");
  await expect(page.getByTestId("shell-header")).toHaveAttribute("data-hydrated", "true");
  await armScrimCounter(page);
  const materialUrl = page.url();
  const materialRow = page.getByTestId(`privacy-material-${privateMaterialId}`);
  await expect(materialRow).toContainText(privateLabel);
  const policySelect = page.getByTestId(`privacy-material-policy-${privateMaterialId}`);
  await expect(policySelect).toHaveValue("private");
  // No confirm furniture on the row.
  await expect(materialRow.getByRole("button")).toHaveCount(0);
  // The seeded ref is inline (no stored original): the name is plain text.
  await expect(
    page.getByTestId(`privacy-material-preview-toggle-${privateMaterialId}`),
  ).toHaveCount(0);
  // One change saves at once on the fetcher rail: toast, same URL, no scrim.
  await policySelect.selectOption("on_scheduling");
  await expect(page.getByTestId("toast").filter({ hasText: "Saved." })).toBeVisible();
  await expect(policySelect).toHaveValue("on_scheduling");
  expect(page.url()).toBe(materialUrl);
  expect(await page.evaluate(() => (window as { __scrimCount?: number }).__scrimCount)).toBe(0);
  // The write is the policy row alone: nothing opened, no receipt, and the
  // record still holds the one name grant (a policy change is no record row).
  expect(await materialWrites(candidate.id, privateMaterialId)).toEqual({
    stream: [["policy_set", "on_scheduling"]],
    receipts: 0,
  });
  await expect(page.getByTestId("consent-history-item")).toHaveCount(1);
  await expect(page.getByTestId("material-history-item")).toHaveCount(0);
  // The rail derivation seats the material on its new stage.
  await expect(page.getByTestId("privacy-rail-auto-shared")).toContainText(
    "Once scheduling starts",
  );
  await expect(page.getByTestId(`rail-material-link-${privateMaterialId}`)).toHaveText(
    privateLabel,
  );

  // The record page shows the entire history.
  await page.goto("/privacy/history");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Record");
  await expect(page.getByTestId("privacy-history-list")).toBeVisible();
  await expect(page.getByTestId("consent-history-item")).toHaveCount(1);
  // The rail states the PRESENT: the live share persists (no manual closer).
  await expect(page.getByTestId("privacy-rail-auto-shared")).toBeVisible();
  await expect(page.getByTestId("privacy-rail-companies")).toBeVisible();
  await page.getByTestId("privacy-history-crumb").click();
  await expect(page).toHaveURL(/\/privacy$/);

  // Exclude a registered company from matching.
  await expect(page.getByTestId("shell-header")).toHaveAttribute("data-hydrated", "true");
  // Re-arm after the history round trip (a full navigation resets the counter).
  await armScrimCounter(page);
  const settledUrl = page.url();
  await expect(page.getByTestId("privacy-section-refusals")).toContainText(
    "Companies you don't match with",
  );
  await expect(page.getByTestId("refusals-empty")).toBeVisible();
  // Select the company by name because the order can change after the search settles.
  await page.getByTestId("refusals-picker-input").fill(orgName);
  // The hit row draws the company's name: it folds inside the list (D-316).
  await expectTypedValuesFold(page, ["combobox-hit-row"]);
  await page.getByTestId("refusals-picker-listbox").getByRole("option", { name: orgName }).click();
  await page.getByTestId("refusals-add").click();
  // Rows are keyed by the refusal ROW id, read back from the db.
  await expect(page.getByTestId("refusals-rows")).toContainText(orgName);
  const [orgRefusal] = await activeRefusals(candidate.id);
  if (orgRefusal === undefined) throw new Error("refusal row missing after add");
  expect(orgRefusal.refusedOrgId).toBe(granteeId);
  await expect(page.getByTestId(`refusals-row-${orgRefusal.id}`)).toBeVisible();
  await expect(page.getByTestId(`refusals-row-${orgRefusal.id}`)).toContainText(orgName);
  // The designation is a record row of its own: the rail's refresh
  // carries it, in the person's words — the picked org's name.
  await expect(page.getByTestId("refusal-history-item")).toHaveCount(1);
  await expect(page.getByTestId("refusal-history-item")).toContainText(orgName);

  // Revoke WIDENS match exposure: step 1 arms only — the refusal stays active.
  await page.getByTestId(`refusals-revoke-${orgRefusal.id}`).click();
  await expect(page.getByTestId(`refusals-revoke-confirm-${orgRefusal.id}`)).toBeVisible();
  expect(await activeRefusals(candidate.id)).toHaveLength(1);
  // Step 2 confirms; the pair may match again.
  await page.getByTestId(`refusals-revoke-confirm-${orgRefusal.id}`).click();
  await expect(page.getByTestId("refusals-empty")).toBeVisible();
  await expect(page.getByTestId(`refusals-row-${orgRefusal.id}`)).toHaveCount(0);
  expect(await activeRefusals(candidate.id)).toEqual([]);

  // A company outside the suggestions can be excluded by name alone.
  const typedName = `Unlisted Trading ${suffix}`;
  await page.getByTestId("refusals-picker-input").fill(typedName);
  await page.getByTestId("refusals-picker-create").click();
  await page.getByTestId("refusals-add").click();
  await expect(page.getByTestId("refusals-rows")).toContainText(typedName);
  const [nameRefusal] = await activeRefusals(candidate.id);
  if (nameRefusal === undefined) throw new Error("name-only refusal row missing after add");
  // No registration certainly matched the typed words — the row stays unbound.
  expect(nameRefusal.refusedOrgId).toBeNull();
  // A name-only row leaves by the SAME two-step door.
  await page.getByTestId(`refusals-revoke-${nameRefusal.id}`).click();
  await page.getByTestId(`refusals-revoke-confirm-${nameRefusal.id}`).click();
  await expect(page.getByTestId("refusals-empty")).toBeVisible();
  expect(await activeRefusals(candidate.id)).toEqual([]);
  // Two designations happened, so two rows stand; neither revocation added
  // one (D-046). With the name grant that is three facts — no door yet.
  await expect(page.getByTestId("refusal-history-item")).toHaveCount(2);
  await expect(page.getByTestId("refusal-history-item").last()).toContainText(orgName);
  await expect(page.getByTestId("privacy-record-see-all")).toHaveCount(0);
  // Every ③ save rode the fetcher rail: byte-identical URL, scrim never mounted.
  expect(page.url()).toBe(settledUrl);
  expect(await page.evaluate(() => (window as { __scrimCount?: number }).__scrimCount)).toBe(0);

  // Application links must wrap without covering the chips.
  // Six active applications at the grantee plus name, email and material
  // chips: the row the report reproduced. The file name holds no break
  // opportunity at all — letters, digits and underscores — so it stays inside
  // the row only by breaking anywhere. Seeded LAST so the ledger counts above
  // stay what they assert.
  const materialLabel = "resume_2026_final_submission_version3_for_matchwire_agent.pdf";
  const materialId = await seedOpenMaterial(candidate.id, granteeId, materialLabel);
  await seedContactShare(candidate.id, granteeId);
  const jobTitles = [
    "Embedded Software Engineer",
    "Product Support",
    "Infrastructure Engineer",
    "QA Engineer",
    "IT Engineer",
    "Customer Success",
  ];
  for (const title of jobTitles) {
    const jobId = await seedScenePublishedJob({ organizationId: granteeId, title, orgName });
    await seedActiveCandidacy(candidate.id, granteeId, jobId);
  }
  await page.goto("/privacy");
  const row = page.getByTestId(`shared-company-${granteeId}`);
  await expect(row.getByTestId(/^shared-candidacy-link-/)).toHaveCount(jobTitles.length);
  await expect(row.getByTestId(`shared-material-chip-${materialId}`)).toHaveText(materialLabel);
  await expect(row.getByTestId(`shared-contact-chip-email-${granteeId}`)).toBeVisible();

  // The link counts every entry on the record page. The sidebar shows only the latest three.
  const door = page.getByTestId("privacy-record-see-all");
  await expect(door).toBeVisible();
  const recordTotal = Number(/\d+/.exec((await door.textContent()) ?? "")?.[0]);
  expect(recordTotal).toBeGreaterThan(3);
  await expect(page.getByTestId("privacy-record-latest").locator("li")).toHaveCount(3);
  await door.click();
  await expect(page).toHaveURL(/\/privacy\/history$/);
  await expect(page.getByTestId("privacy-history-list").locator("li")).toHaveCount(recordTotal);
  await expect(page.getByTestId("refusal-history-item")).toHaveCount(2);
  // Under fifty rows there is one page and no page links.
  await expect(page.getByRole("navigation", { name: "Pagination" })).toHaveCount(0);
  // The row that says the material was shared carries the unbroken file name
  // inside a sentence: at the phone widths, and at the rail's arrival under
  // the WCAG 1.4.12 text spacing, its words stay inside the row and the page
  // does not move sideways.
  await expect(
    page.getByTestId("material-history-item").filter({ hasText: materialLabel }),
  ).toHaveCount(1);
  for (const [width, height, spacing] of [
    [390, 844, false],
    [320, 800, false],
    [981, 900, true],
  ] as const) {
    await test.step(`record at ${String(width)}px${spacing ? " with text spacing" : ""}: rows wrap without horizontal overflow`, async () => {
      await page.setViewportSize({ width, height });
      const style = spacing ? await page.addStyleTag({ content: TEXT_SPACING_CSS }) : null;
      const reading = await measureLedgerRows(page, "privacy-history-list");
      expect(reading.rows).toHaveLength(recordTotal);
      expect(reading.unfit).toEqual([]);
      expect(reading.pageOverflow).toBeLessThanOrEqual(1);
      await style?.evaluate((node) => (node as Element).remove());
    });
  }
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.goto("/privacy");
  // The sidebar record card draws the same rows, three at a time: the walk reads
  // it only while the unbroken name is among them.
  await expect(
    page.getByTestId("privacy-record-latest").locator("li").filter({ hasText: materialLabel }),
  ).toHaveCount(1);
  const expectRecordCardFits = async (): Promise<void> => {
    const reading = await measureLedgerRows(page, "privacy-record-latest");
    expect(reading.rows.filter((row) => row.includes(materialLabel))).toHaveLength(1);
    expect(reading.unfit).toEqual([]);
    expect(reading.pageOverflow).toBeLessThanOrEqual(1);
  };
  // The row takes its shape from its own container, never from the viewport:
  // three columns side by side on the desktop, and stacked where the card is
  // under 36rem — the rail's arrival (981), the old sm edge (640) and the
  // phone (390). At every width no box of a link crosses a chip or the
  // company name, nothing passes the row's right edge, and every chip holds
  // its own words.
  const cellsOf = (boxes: RowBoxes): [DOMRect, DOMRect, DOMRect] => {
    const [company, info, candidacies] = boxes.cells;
    const hasFewerThanThreeCells =
      company === undefined || info === undefined || candidacies === undefined;
    if (hasFewerThanThreeCells) {
      throw new Error("row has fewer than three cells");
    }
    return [company, info, candidacies];
  };
  await test.step("1280px: three cells sit side by side without overlap", async () => {
    await page.setViewportSize({ width: 1280, height: 720 });
    const boxes = await measureSharedRow(page, granteeId);
    const [company, info, candidacies] = cellsOf(boxes);
    expect(company.right).toBeLessThanOrEqual(info.left + 0.5);
    expect(info.right).toBeLessThanOrEqual(candidacies.left + 0.5);
    expect(boxes.links).toHaveLength(jobTitles.length);
    expect(boxes.chips).toHaveLength(3);
    expect(boxes.overlaps).toEqual([]);
    expect(boxes.spills).toEqual([]);
    expect(boxes.unfit).toEqual([]);
    await expectRecordCardFits();
  });
  for (const [width, height] of [
    [981, 720],
    [640, 720],
    [390, 844],
  ] as const) {
    await test.step(`${width}px: three cells stack without overlap`, async () => {
      await page.setViewportSize({ width, height });
      const boxes = await measureSharedRow(page, granteeId);
      const [company, info, candidacies] = cellsOf(boxes);
      expect(company.bottom).toBeLessThanOrEqual(info.top + 0.5);
      expect(info.bottom).toBeLessThanOrEqual(candidacies.top + 0.5);
      expect(boxes.links).toHaveLength(jobTitles.length);
      expect(boxes.chips).toHaveLength(3);
      expect(boxes.overlaps).toEqual([]);
      expect(boxes.spills).toEqual([]);
      expect(boxes.unfit).toEqual([]);
      await expectRecordCardFits();
    });
  }
});

/**
 * Fifty-one standing grants toward one grantee, one a minute apart (the
 * ledger orders newest first and pages fifty at a time), so the record's
 * full page has a second page — the scene the pager's in-page move is
 * judged in. Consent rows are append-only; the spec's first walk TRUNCATEs
 * them before this one runs.
 */
async function seedGrantSeries(personId: string, granteeOrganizationId: string, count: number) {
  await withDb(async (client) => {
    await client.query(
      `INSERT INTO consent_records
         (provenance, occurred_at, person_token, grantee_organization_id, kind, level)
       SELECT 'provided', now() - make_interval(mins => s.n), subject_token, $2, 'granted', 'full'
         FROM persons, generate_series(1, $3::int) AS s(n)
        WHERE persons.id = $1`,
      [personId, granteeOrganizationId, count],
    );
  });
}

/** The ledger pager's number link, read from the one pager the lens draws. */
function historyPageLink(page: Page, label: string) {
  return page
    .getByTestId("privacy-history-lens")
    .getByRole("navigation")
    .getByRole("link", { name: label, exact: true });
}

test("record pagination updates the URL and current link in place and stays enabled during 300ms reads", async ({
  page,
}) => {
  test.setTimeout(180_000);
  const suffix = randomUUID().slice(0, 8);
  const candidateEmail = `consent-pager-${suffix}@example.com`;
  await signIn(page, candidateEmail, "Consent Pager");
  const candidate = await personByEmail(candidateEmail);
  const granteeId = await seedOrganization(`Consent Grantee ${suffix}`);
  await seedGrantSeries(candidate.id, granteeId, 51);

  await page.goto("/privacy/history");
  await expect(page.getByTestId("privacy-history-lens")).toHaveAttribute("aria-busy", "false");
  await expect(page.getByTestId("privacy-history-list").locator("li")).toHaveCount(50);
  await expect(historyPageLink(page, "2")).toBeVisible();
  await expect(page.getByTestId("shell-header")).toHaveAttribute("data-hydrated", "true");
  await installTabMoveObservers(page, {
    busyTestId: "privacy-history-lens",
    triggerSelector: '[data-testid="privacy-history-lens"] nav a',
  });
  await delayTabReads(page);

  await historyPageLink(page, "2").click();
  await expect(page).toHaveURL(/\/privacy\/history\?page=2$/);
  await expect(historyPageLink(page, "2")).toHaveAttribute("aria-current", "page");
  await expect(page.getByTestId("privacy-history-lens")).toHaveAttribute("aria-busy", "false");
  await expect(page.getByTestId("privacy-history-list").locator("li")).toHaveCount(1);
  await historyPageLink(page, "1").click();
  await expect(page).toHaveURL(/\/privacy\/history\?page=1$/);
  await expect(historyPageLink(page, "1")).toHaveAttribute("aria-current", "page");
  await expect(page.getByTestId("privacy-history-lens")).toHaveAttribute("aria-busy", "false");
  await expect(page.getByTestId("privacy-history-list").locator("li")).toHaveCount(50);
  await historyPageLink(page, "2").click();
  await expect(page).toHaveURL(/\/privacy\/history\?page=2$/);
  await expect(page.getByTestId("privacy-history-lens")).toHaveAttribute("aria-busy", "false");
  // The rail beside the lens states the present and never waits.
  await expect(page.getByTestId("privacy-rail-auto-shared")).toBeVisible();

  const delayed = await readTabMoveCounts(page);
  expect(delayed).toBeDefined();
  expect(delayed?.scrims).toBe(0);
  expect(delayed?.busy).toBeGreaterThanOrEqual(3);
  expect(delayed?.pending).toBeGreaterThanOrEqual(1);
  expect(delayed?.disabledWhileBusy).toBe(0);
  await expect(page.getByTestId("tab-pending")).toHaveCount(0);

  // The control round: the same turns with no delay show neither the scrim
  // nor the pending face.
  await undelayTabReads(page);
  await resetTabMoveCounts(page);
  await historyPageLink(page, "1").click();
  await expect(page).toHaveURL(/\/privacy\/history\?page=1$/);
  await expect(page.getByTestId("privacy-history-lens")).toHaveAttribute("aria-busy", "false");
  await historyPageLink(page, "2").click();
  await expect(page).toHaveURL(/\/privacy\/history\?page=2$/);
  await expect(page.getByTestId("privacy-history-lens")).toHaveAttribute("aria-busy", "false");
  const undelayed = await readTabMoveCounts(page);
  expect(undelayed).toBeDefined();
  expect(undelayed?.scrims).toBe(0);
  expectNoPendingUnderBudget(undelayed);
  expect(undelayed?.disabledWhileBusy).toBe(0);
});

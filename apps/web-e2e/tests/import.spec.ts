import { expect, type Page, test } from "@playwright/test";
import { withDb } from "../helpers/db";
import { expectHydrated } from "../helpers/hydration";
import { importJobPayloads, processQueuedImportSources } from "../helpers/import-worker";
import { PLANTED_WORD, PLANTED_WORD_VIEWPORT } from "../helpers/reflow-geometry";
import { personByEmail, signIn } from "../helpers/session";
import { expectOptionRowsReachTouchFloor } from "../helpers/option-row-touch";
import { expectCountSentenceWhole, expectTypedValuesFold } from "../helpers/typed-value-fold";

/**
 * Register URL and JSON Resume sources without waiting, then apply their asynchronously produced drafts in one
 * review. Conflicts default to the existing value so imports never silently replace hand-entered data.
 * The URL worker uses deterministic fetch and extraction seams; without S3, JSON uses the synchronous fallback.
 */

const HAND_SUMMARY = "Manual achievement to preserve";

function asFile(name: string, contents: object) {
  return {
    name,
    mimeType: "application/json",
    buffer: Buffer.from(JSON.stringify(contents), "utf8"),
  };
}

/** A JSON Resume containing one work-history conflict and one new employer. */
const RESUME_FIXTURE = {
  basics: { name: "Alex Taylor" },
  work: [
    { name: "Manual Inc.", position: "Senior Engineer", summary: "Imported achievement" },
    { name: "Gamma LLC", position: "Staff" },
  ],
};

async function handSummaryOf(personId: string): Promise<string | undefined> {
  const resume = await withDb(
    async (client) =>
      (
        await client.query<{ resume: { work?: Array<{ name: string; summary?: string }> } }>(
          "SELECT resume FROM persons WHERE id = $1",
          [personId],
        )
      ).rows[0]?.resume,
  );
  return resume?.work?.find((entry) => entry.name === "Manual Inc.")?.summary;
}

test("batch import returns immediately and one review after processing keeps manual text by default", async ({
  page,
}) => {
  const email = await signIn(page);
  await expect(page.locator("html")).toHaveAttribute("lang", "en");
  const person = await personByEmail(email);

  // Create the work-history entry that the imported draft will conflict with.
  await page.getByTestId("work-add").click();
  await page.getByTestId("work-form-name-input").fill("Manual Inc.");
  await page.getByTestId("work-form-position").fill("Backend Engineer");
  await page.getByTestId("work-form-summary").fill(HAND_SUMMARY);
  await page.getByTestId("work-form-submit").click();
  // copy-free: job title entered in the work form.
  await expect(page.getByTestId("work-entry-0")).toContainText("Backend Engineer");

  // Revalidation after saving work history can remount the rail and discard local input state under load, so
  // retry filling each URL together with the add button becoming enabled.
  await expect(async () => {
    await page.getByTestId("import-url-input").fill("https://import-e2e.example.com/profile");
    await expect(page.getByTestId("import-url-add")).toBeEnabled({ timeout: 1500 });
  }).toPass();
  await page.getByTestId("import-url-add").click();
  await expect(async () => {
    await page.getByTestId("import-url-input").fill("https://import-e2e.example.com/fails");
    await expect(page.getByTestId("import-url-add")).toBeEnabled({ timeout: 1500 });
  }).toPass();
  await page.getByTestId("import-url-add").click();
  await page.getByTestId("import-file").setInputFiles(asFile("resume.json", RESUME_FIXTURE));
  await page.getByTestId("import-submit").click();

  // The action returns immediately: URL sources remain queued while the JSON source uses the synchronous
  // fallback because S3 is unavailable.
  const rows = page.getByTestId("import-row");
  await expect(rows).toHaveCount(3);
  await expect(page.getByTestId("import-tray")).toContainText("Waiting");
  await expect(page.getByTestId("import-progress")).toBeVisible();

  // Queue payloads contain identifiers only: no URL, file body, or key. The
  // tray row belongs to a person, who belongs to no organization (ADR-0070),
  // so the id is the source's alone.
  const payloads = await importJobPayloads(person.id);
  // Exactly the two URL sources: the JSON one took the synchronous fallback
  // and never reached the queue. A person-scoped read makes the count this
  // walk's own, whatever a sibling test left in the queue.
  expect(payloads).toHaveLength(2);
  for (const payload of payloads) {
    expect(Object.keys(payload).sort()).toEqual(["sourceId"]);
  }

  // The URL coordinate is reviewable before either worker runs, beside the
  // synchronous file's entry drafts.
  // copy-free: the banner interpolates the plural draft count.
  await expect(page.getByTestId("import-review-banner")).toContainText(/\b3 drafts\b/u);
  // copy-free: the banner interpolates the singular clash count.
  await expect(page.getByTestId("import-review-banner")).toContainText(/\b1 clash\b/u);
  const urlDraft = page.getByTestId("import-url-draft");
  // copy-free: the draft displays the submitted source URL.
  await expect(urlDraft).toContainText("https://import-e2e.example.com/profile");
  await urlDraft.getByRole("button", { name: "Leave out", exact: true }).click();
  await expect(page.getByTestId("import-url-draft")).toHaveCount(0);
  const conflict = page.getByTestId("import-conflict-entry");
  await expect(conflict).toBeVisible();
  // Every field-level conflict defaults to the existing value.
  const positionField = conflict.getByTestId("import-conflict-field-position");
  await expect(positionField.locator('input[type="radio"]').first()).toBeChecked();
  // Both cards are open: their headings, the two values and the choice's
  // legend fold inside the card (D-311, D-316).
  await expectTypedValuesFold(page, [
    "import-conflict-title",
    "import-draft-title",
    "import-draft-value",
    "import-current-value",
    "import-conflict-legend",
  ]);
  // The choice's two rows reach the touch floor, read on this page (D-344).
  await expectOptionRowsReachTouchFloor(page, ["import-conflict-options"]);

  // Confirm the conflict with the default → nothing changes in the document.
  await conflict.getByRole("button", { name: "Apply as is", exact: true }).click();
  await expect(page.getByTestId("import-conflict-entry")).toHaveCount(0);
  expect(await handSummaryOf(person.id)).toBe(HAND_SUMMARY);

  // Apply the NEW employer draft as-is → appended after the hand entry
  // (work renders as company groups — the new employer becomes a group head).
  const draftEntry = page.getByTestId("import-draft-entry");
  await draftEntry.getByRole("button", { name: "Apply as is", exact: true }).click();
  await expect(page.getByTestId("work-entry-1")).toContainText("Staff");
  // copy-free: company from the imported resume.
  await expect(page.getByTestId("work-group-1")).toContainText("Gamma LLC");
  expect(await handSummaryOf(person.id)).toBe(HAND_SUMMARY);

  // Run the real worker through scripted fetch and extraction seams. One source produces a skills draft while
  // its sibling fails without affecting the successful source.
  expect(await processQueuedImportSources(person.id)).toBe(2);
  await page.reload();
  // The reject button below is client state, so re-gate on hydration after the
  // reload — the assertions in between read SSR markup and would not.
  await expectHydrated(page);
  await expect(page.getByTestId("import-tray")).toContainText("Failed");
  await expect(page.getByTestId("import-row-error")).toBeVisible();
  // Worker settle preserves the human's URL dismissal; extraction cannot
  // resurrect the registration-time card.
  await expect(page.getByTestId("import-url-draft")).toHaveCount(0);
  // The 404 row's fetch_failed is retryable, so the candidate tray offers the re-run control.
  await expect(page.locator('[data-testid^="import-row-retry-"]')).toBeVisible();
  await expect(page.getByTestId("import-review-skills")).toContainText("Go");

  // Rejecting the skills draft consumes it without changing the profile.
  await page
    .getByTestId("import-review-skills")
    .getByRole("button", { name: "Leave out", exact: true })
    .click();
  await expect(page.getByTestId("import-review")).toHaveCount(0);
  await expect(page.getByTestId("import-tray")).toContainText("Applied");
  expect(await handSummaryOf(person.id)).toBe(HAND_SUMMARY);
});

test("applying all drafts includes basics and closes the panel", async ({ page }) => {
  const email = await signIn(page);
  await expect(page.locator("html")).toHaveAttribute("lang", "en");
  // Remove the seeded name so the import can supply a missing value.
  await withDb((client) =>
    client.query(
      "UPDATE persons SET name = '', resume = resume #- '{basics,name}' WHERE email = $1",
      [email],
    ),
  );
  await page.reload();
  await expectHydrated(page);

  // A fresh profile has no work history, so every entry draft lands as news
  // across two sections (work + skills) — plus the name draft.
  await page.getByTestId("import-file").setInputFiles(
    asFile("bulk.json", {
      basics: { name: "Alex Taylor" },
      work: [{ name: "Delta Inc.", position: "SRE" }],
      skills: [{ name: "Go" }],
    }),
  );
  await page.getByTestId("import-submit").click();

  // copy-free: the banner interpolates the plural draft count.
  await expect(page.getByTestId("import-review-banner")).toContainText(/\b3 drafts\b/u);
  // copy-free: name from the imported resume.
  await expect(page.getByTestId("import-name-draft")).toContainText("Alex Taylor");
  await expectHydrated(page);
  // Editing the name draft prefills the single free-form field.
  await page.getByTestId("import-edit-basics:name").click();
  // copy-free: the imported name comes from the resume.
  await expect(page.getByTestId("basics-name")).toHaveValue("Alex Taylor");
  await page.getByTestId("import-review-apply-all").click();

  // One click applies everything: the review drains (entries first, then the
  // basics chain) and every draft lands — the name included.
  await expect(page.getByTestId("import-review")).toHaveCount(0);
  await expect(page.getByTestId("import-tray")).toContainText("Applied");
  await expect(page.getByTestId("work-entry-0")).toContainText("SRE");
  await expect(page.getByTestId("skills-entry-0")).toContainText("Go");
  const person = await personByEmail(email);
  expect((person.resume as { basics?: { name?: string } }).basics?.name).toBe("Alex Taylor");
});

test("only the active button spins and keeps focus, then recovers after failure and returns focus to the section on success", async ({
  page,
}) => {
  await signIn(page);
  await expect(page.locator("html")).toHaveAttribute("lang", "en");
  await page.goto("/profile");
  await expectHydrated(page);
  await page
    .getByTestId("import-file")
    .setInputFiles(asFile("hands.json", { skills: [{ name: "Go" }, { name: "Rust" }] }));
  await page.getByTestId("import-submit").click();
  await expect(page.getByTestId("import-review-banner")).toBeVisible();
  await expectHydrated(page);

  const section = page.getByTestId("import-review-skills");
  const card = section.getByTestId("import-draft-entry").first();
  const apply = card.locator('[data-testid^="import-apply-"]');
  const dismiss = card.locator('[data-testid^="import-dismiss-"]');

  // Cut off at once, as a send made offline is: the answer can arrive without
  // the review ever having drawn the send as running.
  let mode: "cut" | "hold" | "pass" = "cut";
  let release: () => void = () => undefined;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route("**/profile**", async (route) => {
    if (route.request().method() !== "POST" || mode === "pass") return route.fallback();
    if (mode === "hold") await held;
    return route.abort();
  });
  await apply.focus();
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("send-failed")).toBeVisible();
  await expect(apply).not.toHaveAttribute("aria-busy", "true");
  await expect(apply).toBeEnabled();
  await expect(apply).toBeFocused();

  // Cut off after a while: only the pressed hand spins, and it keeps the focus.
  mode = "hold";
  await page.keyboard.press("Enter");
  await expect(apply).toHaveAttribute("aria-busy", "true");
  await expect(apply).toBeFocused();
  await expect(dismiss).toBeDisabled();
  await expect(dismiss).not.toHaveAttribute("aria-busy", "true");
  release();
  await expect(apply).not.toHaveAttribute("aria-busy", "true");
  await expect(apply).toBeEnabled();
  await expect(apply).toBeFocused();
  await expect(dismiss).toBeEnabled();

  // The same hand is the retry: the card leaves and its section takes the focus.
  mode = "pass";
  await page.keyboard.press("Enter");
  await expect(section.getByTestId("import-draft-entry")).toHaveCount(1);
  await expect(section).toBeFocused();
});

test("pasted text reaches the worker and profile without fetching or storage", async ({ page }) => {
  const email = await signIn(page);
  await expect(page.locator("html")).toHaveAttribute("lang", "en");
  const person = await personByEmail(email);

  // Stage one paste: the first line becomes the row label.
  await page
    .getByTestId("import-paste-input")
    .fill("Career highlights\nThree years of Go and payment operations.");
  await page.getByTestId("import-paste-add").click();
  await page.getByTestId("import-submit").click();

  const rows = page.getByTestId("import-row");
  await expect(rows).toHaveCount(1);
  await expect(page.getByTestId("import-tray")).toContainText("Waiting");
  // Label-only card: the first non-blank line names it, nothing opens (ref is empty).
  const materialLabel = page.locator('[data-testid^="material-label-"]');
  // copy-free: the label comes from the first line of the pasted material.
  await expect(materialLabel).toContainText("Career highlights");
  await expect(materialLabel).not.toHaveAttribute("href", /.+/);
  await expect(page.locator('[data-testid^="material-preview-"]')).not.toHaveAttribute(
    "href",
    /.+/,
  );

  // Queue payloads contain identifiers only — never the pasted body.
  const payloads = await importJobPayloads(person.id);
  expect(payloads).toHaveLength(1);
  for (const payload of payloads) {
    expect(Object.keys(payload).sort()).toEqual(["sourceId"]);
  }

  // The real worker grows the draft from the in-row body: the helper's fetch
  // and storage seams stay untouched for this kind.
  expect(await processQueuedImportSources(person.id)).toBe(1);
  // One share on record toward the lane's organization (the row shape of
  // `consent.spec.ts`'s seedOpenMaterial), so the reload below draws the
  // card's tag with its count sentence — no seeded material is shared.
  const materialId = await withDb(async (client) => {
    const shared = await client.query<{ material_id: string }>(
      `INSERT INTO material_consent_records
         (provenance, occurred_at, person_token, material_id, kind, grantee_organization_id)
       SELECT 'provided', now(), persons.subject_token, source.id, 'company_granted', $2
         FROM persons JOIN profile_import_sources source ON source.person_id = persons.id
        WHERE persons.id = $1
       RETURNING material_id`,
      [person.id, person.organizationId],
    );
    expect(shared.rows).toHaveLength(1);
    return shared.rows[0]?.material_id ?? "";
  });
  await page.reload();
  await expectHydrated(page);
  await expect(page.getByTestId("import-tray")).toContainText("Loaded");
  await expect(page.getByTestId("import-review-skills")).toContainText("Go");

  // Apply the drafts in one click — the pasted material's skill lands in the document.
  await page.getByTestId("import-review-apply-all").click();
  await expect(page.getByTestId("import-review")).toHaveCount(0);
  await expect(page.getByTestId("skills-entry-0")).toContainText("Go");
  await expect(page.getByTestId("import-tray")).toContainText("Applied");

  // The pasted material's tag, with the longest policy and count sentence the
  // catalogue holds: the count stays beside its unit and the tag inside the
  // card (D-325).
  await expectCountSentenceWhole(page, ["shelf-tag-shared-count"], materialId);

  // The material's name is whole on its card: an unbroken word in its place
  // folds inside the card instead of being cut (D-327).
  await expectTypedValuesFold(page, ["shelf-material-name"], materialId);
});

/** POSTs the page sends to one route (its document path or its `.data` twin). */
function postsTo(page: Page, route: string): string[] {
  const seen: string[] = [];
  page.on("request", (request) => {
    if (request.method() !== "POST") return;
    const path = new URL(request.url()).pathname;
    if (path === route || path === `${route}.data`) seen.push(path);
  });
  return seen;
}

const IMPORT_DOCUMENT_MAX_BYTES = 10 * 1024 * 1024;

test("holding Enter stages one paste and inserts no newline after focus moves", async ({
  page,
}) => {
  await signIn(page);
  await expect(page.locator("html")).toHaveAttribute("lang", "en");
  const paste = page.getByTestId("import-paste-input");
  const add = page.getByTestId("import-paste-add");
  // The rail hydrates under load: the hand arms once something is typed.
  await expect(async () => {
    await paste.fill("Held key\nBody");
    await expect(add).toBeEnabled({ timeout: 1500 });
  }).toPass();
  await add.focus();
  // A held key: the first key-down presses the hand, the rest are its repeats.
  for (let down = 0; down < 6; down += 1) await page.keyboard.down("Enter");
  await expect(paste).toBeFocused();
  await expect(paste).toHaveValue("");
  await expect(page.locator('[data-testid="import-staged"] > li')).toHaveCount(1);
  // Once the key is up, the next Enter is the person's own line break.
  await page.keyboard.up("Enter");
  await page.keyboard.press("Enter");
  await expect(paste).toHaveValue("\n");
});

test("keyboard removal disables the trigger and moves focus to the materials section when the row leaves", async ({
  page,
}) => {
  await signIn(page);
  await expect(page.locator("html")).toHaveAttribute("lang", "en");
  await page.goto("/profile");
  await expectHydrated(page);
  // These are the contents of two pasted materials.
  for (const text of [
    "Career highlights\nThree years of Go.",
    "Portfolio highlights\nPayment operations.",
  ]) {
    await page.getByTestId("import-paste-input").fill(text);
    await page.getByTestId("import-paste-add").click();
  }
  await page.getByTestId("import-submit").click();
  await expect(page.getByTestId("import-row")).toHaveCount(2);
  await page.reload();
  await expectHydrated(page);

  const remove = page
    .locator('[data-testid^="import-row-remove-"]:not([data-testid*="-confirm-"])')
    .first();
  await remove.focus();
  await page.keyboard.press("Enter");
  // The question's own first focus settles before the confirming press.
  await expect(page.locator("[data-confirm-popover-cancel]")).toBeFocused();
  await page.locator('[data-testid^="import-row-remove-confirm-"]').focus();
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("import-row")).toHaveCount(1);
  // The trigger took the focus back, closed for its own send and left with
  // its row: the shelf it stood in holds the focus, not `body`.
  await expect(page.getByTestId("import-tray")).toBeFocused();
});

test("staging rejects files over 10 MB and the eleventh source without submitting", async ({
  page,
}) => {
  await signIn(page);
  await expect(page.locator("html")).toHaveAttribute("lang", "en");
  const posts = postsTo(page, "/profile");
  const fileInput = page.getByTestId("import-file");
  const error = page.getByTestId("import-error");

  // One byte over: not staged, refused by name in the tray's own Banner.
  await fileInput.setInputFiles({
    name: "too-big.json",
    mimeType: "application/json",
    buffer: Buffer.alloc(IMPORT_DOCUMENT_MAX_BYTES + 1, 0x20),
  });
  // copy-free: the size error includes the staged filename.
  await expect(error).toHaveText("The file is over the 10 MB limit: too-big.json");
  await expect(error).toHaveAttribute("role", "alert");
  await expect(page.getByTestId("import-staged")).toHaveCount(0);
  await expect(page.getByTestId("import-submit")).toBeDisabled();

  // Eleven small files in one pick: the first ten stage in order, the eleventh is refused.
  await fileInput.setInputFiles(
    Array.from({ length: 11 }, (_, index) => asFile(`small-${String(index + 1)}.json`, {})),
  );
  const staged = page.getByTestId("import-staged").locator("li");
  await expect(staged).toHaveCount(10);
  // copy-free: filename of the tenth staged source.
  await expect(staged.last()).toContainText("small-10.json");
  await expect(error).toHaveText("At most 10 sources per batch");

  // A full list also refuses a typed URL, and keeps what was typed.
  await page.getByTestId("import-url-input").fill("https://import-e2e.example.com/eleventh");
  await page.getByTestId("import-url-add").click();
  await expect(staged).toHaveCount(10);
  await expect(page.getByTestId("import-url-input")).toHaveValue(
    "https://import-e2e.example.com/eleventh",
  );
  await expect(error).toHaveText("At most 10 sources per batch");

  // A staged name folds beside Remove (D-335). The reading sends nothing either.
  await expectTypedValuesFold(page, ["rail-staged-name"]);
  await expect(staged).toHaveCount(10);
  // The decided shape itself, which the fold reading does not see: Remove stands
  // beside its name, not under it, and staged rows keep 8px between them. Read
  // where the shape matters — at the lane's narrowest width, with the first two
  // names folded — so a row that only wraps or stacks when narrow is seen too.
  const home = page.viewportSize();
  await page.setViewportSize(PLANTED_WORD_VIEWPORT);
  const shape = await staged.evaluateAll((rows, word) => {
    const firstTwo = rows.slice(0, 2);
    const names = firstTwo.map((row) => row.querySelector('[data-testid="import-staged-name"]'));
    const texts = names.map((name) => name?.textContent ?? "");
    for (const name of names) if (name) name.textContent = word;
    const read = firstTwo.map((row, index) => {
      const name = names[index]?.getBoundingClientRect();
      const remove = row.querySelector("button")?.getBoundingClientRect();
      const box = row.getBoundingClientRect();
      return {
        top: box.top,
        bottom: box.bottom,
        beside:
          name !== undefined &&
          remove !== undefined &&
          remove.left >= name.right - 1 &&
          remove.top < name.bottom &&
          remove.bottom > name.top,
      };
    });
    names.forEach((name, index) => {
      if (name) name.textContent = texts[index] ?? "";
    });
    return read;
  }, PLANTED_WORD);
  if (home !== null) await page.setViewportSize(home);
  expect(shape.map((row) => row.beside)).toEqual([true, true]);
  expect((shape[1]?.top ?? Number.NaN) - (shape[0]?.bottom ?? Number.NaN)).toBeCloseTo(8, 1);

  expect(posts).toEqual([]);
});

test("without S3 the profile only accepts JSON Resume files", async ({ page }) => {
  // The e2e web server runs with S3 unset (playwright.config webServer env),
  // so PDF has no synchronous path: `.pdf` leaves the seat's `accept`. The
  // seat's words are import-tray.test.tsx's.
  await signIn(page);
  await expect(page.locator("html")).toHaveAttribute("lang", "en");

  const fileInput = page.getByTestId("import-file");
  const accept = await fileInput.getAttribute("accept");
  expect(accept).not.toContain("pdf");
  expect(accept).toContain(".json");
});

test("below 1000px the rail toggles as a drawer before the main content in DOM order", async ({
  page,
}) => {
  await page.setViewportSize({ width: 375, height: 812 });
  await signIn(page);
  await expect(page.locator("html")).toHaveAttribute("lang", "en");

  const toggle = page.getByTestId("import-drawer-toggle");
  await expect(toggle).toBeVisible();
  await expect(page.getByTestId("import-tray")).toBeHidden();
  await toggle.click();
  await expect(page.getByTestId("import-tray")).toBeVisible();
  await expect(toggle).toHaveAttribute("aria-expanded", "true");

  // DOM order: the rail's aside precedes the profile document.
  const order = await page.evaluate(() => {
    const aside = document.querySelector('[data-testid="import-rail-slot"]');
    const editor = document.querySelector('[data-testid="section-basics"]');
    if (aside === null || editor === null) return "missing";
    const position = aside.compareDocumentPosition(editor);
    return (position & Node.DOCUMENT_POSITION_FOLLOWING) !== 0 ? "aside-first" : "editor-first";
  });
  expect(order).toBe("aside-first");
});

import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import { withDb } from "../helpers/db";
import { expectExplainChipsReachTouchFloor } from "../helpers/explain-chip-touch";
import {
  personByEmail,
  profileVersions,
  reindexPayloads,
  signIn,
  signOutViaShell,
} from "../helpers/session";
import { CANDIDATE_PROFILE_VERSION } from "@matchwire/schema";
import { expectOpenedFormFits, expectTypedValuesFold } from "../helpers/typed-value-fold";

/**
 * Covers entry-unit confirmation, per-entry edit and undoable deletion, session
 * handling, canonical validation, versioning, reindex pairing, and the inferred
 * provenance chip. Each test uses a fresh person.
 */

test("email sign-in creates a person and /profile renders; sign-out ends the session", async ({
  page,
}) => {
  const email = await signIn(page);
  await expect(page.locator("html")).toHaveAttribute("lang", "en");
  const person = await personByEmail(email);
  expect(person.id).toBeTruthy();
  // Read section state from the document's basics chip.
  await expect(page.getByTestId("section-basics-status")).toBeVisible();
  await expect(page.getByTestId("basics-contacts")).toContainText(email);

  await signOutViaShell(page);
  await expect(page).toHaveURL(/\/signin$/);
  await page.goto("/profile");
  await expect(page).toHaveURL("/signin?returnTo=%2Fprofile");
});

test("first run saves basics, work, bulk skills and a language in separate versions", async ({
  page,
}) => {
  const email = await signIn(page);
  await expect(page.locator("html")).toHaveAttribute("lang", "en");
  const person = await personByEmail(email);
  // An empty work section keeps its state chip and manual-entry action without
  // repeating generic empty-state prose.
  await expect(page.getByTestId("section-work-status")).toHaveText("Still empty");
  await expect(page.getByTestId("section-work-empty")).toHaveCount(0);
  await expect(page.getByTestId("work-add")).toHaveText("Write by hand");
  const jobsBefore = (await reindexPayloads(person.id)).length;

  // Basics retains one explicit section save.
  await expect(page.locator('input[type="email"]')).toHaveCount(0);
  await page.getByTestId("basics-summary").fill("I have built payment systems for ten years.");
  await page.getByTestId("basics-save").click();
  await expect(page.getByTestId("toast")).toContainText("Saved");
  const afterBasics = await personByEmail(email);
  expect(afterBasics.resume).not.toHaveProperty("basics.email");
  expect(afterBasics.email).toBe(email);

  // Confirm work with company, title, and department while retaining default employment type.
  await page.getByTestId("work-add").click();
  await page.getByTestId("work-form-name-input").fill("ACME Inc.");
  await page.getByTestId("work-form-position").fill("Senior Engineer");
  await page.getByTestId("work-form-department").fill("Payments Platform");
  await expect(page.getByTestId("work-form-employment")).toHaveValue("FULL_TIME");
  // The employment select shares its grid row with the department input; the
  // shared control-height token must keep the row flush.
  const departmentBox = await page.getByTestId("work-form-department").boundingBox();
  const employmentBox = await page.getByTestId("work-form-employment").boundingBox();
  expect(departmentBox).not.toBeNull();
  expect(employmentBox?.height).toBe(departmentBox?.height);
  // The open form at 320: the start and end year/month pairs stay inside it
  // (D-321), and so does the achievements row with the English label and
  // button planted, with and without text spacing (D-324); the employment
  // select draws the longest English type whole, folded (D-332).
  await expectOpenedFormFits(page, ["work-form"]);
  await page.getByTestId("work-form-submit").click();
  // copy-free: job title entered in the work form.
  await expect(page.getByTestId("work-entry-0")).toContainText("Senior Engineer");
  await expect(page.getByTestId("work-entry-0")).toContainText("Full-time employee");
  // A confirmed entry changes section status and the add-action label.
  await expect(page.getByTestId("section-work-status")).toHaveText("Reflected");
  await expect(page.getByTestId("work-add")).toHaveText("Add work history");

  // In the English UI, Japanese commas still split a paste into three chips
  // with one confirmation and one version.
  await page.getByTestId("skills-add").click();
  await page.getByTestId("skills-bulk-input").fill("Go、Kubernetes、On-call design");
  await expect(page.getByTestId("skills-entry-0")).toContainText("Go");
  await expect(page.getByTestId("skills-entry-1")).toContainText("Kubernetes");
  // copy-free: skill from the pasted list.
  await expect(page.getByTestId("skills-entry-2")).toContainText("On-call design");
  await page.getByTestId("skills-bulk-close").click();

  // Japanese kana should find the language even when its display name is English
  // (ADR-0174).
  await page.getByTestId("languages-add").click();
  await page.getByTestId("languages-form-language-input").fill("にほんご");
  await page.getByTestId("languages-form-language-option-0").click();
  await page.getByTestId("languages-form-level").selectOption("fluent");
  await page.getByTestId("languages-form-submit").click();
  await expect(page.getByTestId("languages-entry-0")).toContainText("Japanese");

  await page.reload();
  // Company name heads the group; title and department remain on the role row.
  // copy-free: company entered above.
  await expect(page.getByTestId("work-group-0")).toContainText("ACME Inc.");
  // copy-free: department entered above.
  await expect(page.getByTestId("work-entry-0")).toContainText("Payments Platform");
  await expect(page.getByTestId("skills-entry-0")).toContainText("Go");
  await expect(page.getByTestId("languages-entry-0")).toContainText("Fluent");
  await expect(page.getByTestId("section-work-status")).toHaveText("Reflected");

  // Four entry-unit confirmations produce four versions after the sign-up baseline;
  // the three-skill batch is one confirmation.
  expect(await profileVersions(person.id)).toEqual([1, 2, 3, 4, 5]);

  // Each save schedules a reindex for this person.
  const payloads = await reindexPayloads(person.id);
  expect(payloads.length).toBe(jobsBefore + 4);
  for (const payload of payloads) {
    expect(Object.keys(payload).sort()).toEqual(["personId"]);
    expect(payload).toEqual({ personId: person.id });
  }

  // Removing a skill uses the shared deletion toast.
  await page.getByTestId("skills-remove-2").click();
  await expect(page.getByTestId("skills-entry-2")).toHaveCount(0);
  await expect(page.getByTestId("toast")).toContainText("Deleted");

  // Proficiency is editable but absent from the normal summary. Revalidation from
  // the preceding deletion can close the editor under load, so retry opening and
  // locating the form as one operation.
  await expect(async () => {
    await page.getByTestId("skills-edit-0").click();
    await expect(page.getByTestId("skills-form-name-input")).toHaveValue("Go", { timeout: 1500 });
  }).toPass();
  await page.getByTestId("skills-form-level").selectOption("4");
  await page.getByTestId("skills-form-submit").click();
  await expect(page.getByTestId("skills-entry-0")).toContainText("Go");
});

test("current employment hides the end date and persists", async ({ page }) => {
  const email = await signIn(page);
  await expect(page.locator("html")).toHaveAttribute("lang", "en");
  await page.getByTestId("work-add").click();
  await page.getByTestId("work-form-name-input").fill("Harukawa");
  await page.getByTestId("work-form-position").fill("Engineer");
  await page.getByTestId("work-form-start-year").selectOption("2019");
  await page.getByTestId("work-form-start-month").selectOption("4");
  await expect(page.getByTestId("work-form-end-year")).toBeVisible();
  await page.getByTestId("work-form-current").check();
  await expect(page.getByTestId("work-form-end-year")).toHaveCount(0);
  await page.getByTestId("work-form-submit").click();
  await expect(page.getByTestId("work-entry-0")).toBeVisible();

  const person = await personByEmail(email);
  const resume = person.resume as { work: Array<{ current?: boolean }> };
  expect(resume.work[0]?.current).toBe(true);
});

test("ongoing work and education checkboxes align vertically with their labels", async ({
  page,
}) => {
  await signIn(page);
  await expect(page.locator("html")).toHaveAttribute("lang", "en");
  await page.getByTestId("work-add").click();
  await page.getByTestId("education-add").click();

  for (const testId of ["work-form-current", "education-form-current"]) {
    const checkbox = page.getByTestId(testId);
    const label = checkbox.locator("xpath=..");
    const checkboxBox = await checkbox.boundingBox();
    const labelBox = await label.boundingBox();
    expect(checkboxBox).not.toBeNull();
    expect(labelBox).not.toBeNull();
    if (checkboxBox === null || labelBox === null) {
      continue;
    }
    const checkboxCenter = checkboxBox.y + checkboxBox.height / 2;
    const labelCenter = labelBox.y + labelBox.height / 2;
    expect(Math.abs(checkboxCenter - labelCenter)).toBeLessThanOrEqual(1);
  }
  // The education form is open here, so it is read here: at 320 nothing in it
  // is wider than its box, and its degree select draws the longest English
  // degree whole, folded, with and without text spacing (D-332).
  await expectOpenedFormFits(page, ["education-form"]);
});

test("editing prefills the entry and optimistic deletion supports undo", async ({ page }) => {
  const email = await signIn(page);
  await expect(page.locator("html")).toHaveAttribute("lang", "en");
  await page.getByTestId("work-add").click();
  await page.getByTestId("work-form-name-input").fill("ACME Inc.");
  await page.getByTestId("work-form-position").fill("Engineer");
  await page.getByTestId("work-form-submit").click();
  await expect(page.getByTestId("work-entry-0")).toContainText("Engineer");

  // Edit reuses the prefilled inline form and changes only this entry.
  await page.getByTestId("work-edit-0").click();
  await expect(page.getByTestId("work-form-name-input")).toHaveValue("ACME Inc.");
  await page.getByTestId("work-form-position").fill("Staff Engineer");
  await page.getByTestId("work-form-submit").click();
  // copy-free: job title entered in the work form.
  await expect(page.getByTestId("work-entry-0")).toContainText("Staff Engineer");

  // Deletion exposes an undo action that restores the entry.
  await page.getByTestId("work-remove-0").click();
  await expect(page.getByTestId("work-entry-0")).toHaveCount(0);
  await expect(page.getByTestId("toast")).toContainText("Deleted");
  await page.getByTestId("toast-action").click();
  // copy-free: job title entered in the work form.
  await expect(page.getByTestId("work-entry-0")).toContainText("Staff Engineer");

  const person = await personByEmail(email);
  const resume = person.resume as { work: Array<{ position: string }> };
  expect(resume.work).toHaveLength(1);
  expect(resume.work[0]?.position).toBe("Staff Engineer");
});

test("clearing a skill name shows a field error without writing a version", async ({ page }) => {
  const email = await signIn(page);
  await expect(page.locator("html")).toHaveAttribute("lang", "en");
  const person = await personByEmail(email);

  // Seed one skill through the combobox's register-as-typed row.
  await page.getByTestId("skills-add").click();
  await page.getByTestId("skills-bulk-input").fill("TypeScript");
  // The create row draws the typed word: it folds inside the list (D-311).
  await expectTypedValuesFold(page, ["combobox-create-row"]);
  await page.getByTestId("skills-bulk-create").click();
  // copy-free: skill entered above.
  await expect(page.getByTestId("skills-entry-0")).toContainText("TypeScript");

  await page.getByTestId("skills-edit-0").click();
  await page.getByTestId("skills-form-name-input").fill("");
  const nameFieldError = page.getByTestId("skills-form-name-field").locator(".text-error-text");
  await expect(nameFieldError).toHaveText("Please fill in this field.");

  // The POST still goes out and the canonical contract rejects it. The
  // mapped error stays inline and is repeated in the keyboard-accessible
  // summary; its link returns focus to the invalid field without exposing a
  // raw schema path.
  const rejection = page.waitForResponse(
    (response) => response.url().includes("/profile") && response.request().method() === "POST",
  );
  await page.getByTestId("skills-form-submit").click();
  expect((await rejection).status()).toBe(400);
  await expect(nameFieldError).toHaveText("Please fill in this field.");
  const summary = page.getByTestId("skills-form-field-errors");
  await expect(summary).toContainText("Some fields need your attention");
  // copy-free: an internal field path must never appear in the error.
  await expect(summary).not.toContainText("skills.0.name");
  await summary.getByRole("link", { name: "Please fill in this field." }).click();
  await expect(page.getByTestId("skills-form-name-input")).toBeFocused();
  // The rejected edit adds no version beyond the initial bulk write.
  expect(await profileVersions(person.id)).toEqual([1, 2]);
});

test("provenance: the inferred chip explains itself; an edit keeps a missing employment type unset and a hand-created entry saves as provided", async ({
  page,
}) => {
  const email = `seeded-${randomUUID()}@example.com`;
  const seededResume = {
    schemaVersion: CANDIDATE_PROFILE_VERSION,
    basics: { name: "Seeded Person" },
    work: [{ name: "Inferred Inc.", position: "Engineer", provenance: "inferred" }],
  };
  await withDb(async (client) => {
    const inserted = await client.query(
      "INSERT INTO persons (name, email, resume) VALUES ($1, $2, $3) RETURNING id",
      ["Seeded Person", email, JSON.stringify(seededResume)],
    );
    await client.query(
      "INSERT INTO profile_versions (person_id, version, resume) VALUES ($1, 1, $2)",
      [inserted.rows[0].id, JSON.stringify(seededResume)],
    );
  });

  await signIn(page, email, "Seeded Person");
  await expect(page.locator("html")).toHaveAttribute("lang", "en");
  const provenance = page.getByTestId("provenance-badge");
  await expect(provenance).toHaveText("inferred");
  // The chip is a button: a press opens the sentence that says what the word
  // is, Escape closes it and leaves focus on the chip (D-327).
  await expect(page.getByTestId("provenance-badge-explanation")).toHaveCount(0);
  await provenance.click();
  await expect(page.getByTestId("provenance-badge-explanation")).toHaveText(
    "Where this item came from (not editable)",
  );
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("provenance-badge-explanation")).toHaveCount(0);
  await expect(provenance).toBeFocused();
  // No seeded person holds an explained chip, so its touch box is read here,
  // on the page as it stands (D-327).
  await expectExplainChipsReachTouchFloor(page, ["profile-provenance-chip"]);

  // Missing employment type remains unset rather than defaulting an existing entry.
  await page.getByTestId("work-edit-0").click();
  await expect(page.getByTestId("work-form-employment")).toHaveValue("");
  await page.getByTestId("work-form-position").fill("Staff Engineer");
  await page.getByTestId("work-form-submit").click();
  // copy-free: job title entered in the work form.
  await expect(page.getByTestId("work-entry-0")).toContainText("Staff Engineer");

  await page.getByTestId("education-add").click();
  await page.getByTestId("education-form-institution").fill("University of Tokyo");
  await page.getByTestId("education-form-submit").click();
  // copy-free: institution entered above.
  await expect(page.getByTestId("education-entry-0")).toContainText("University of Tokyo");

  const person = await personByEmail(email);
  const resume = person.resume as {
    work: Array<{ employmentType?: string }>;
    education: Array<{ provenance: string }>;
  };
  expect(resume.work[0]?.employmentType).toBeUndefined();
  expect(resume.education[0]?.provenance).toBe("provided");
});

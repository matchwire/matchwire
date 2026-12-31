import { randomUUID } from "node:crypto";
import { expect, type Page, test } from "@playwright/test";
import { CANDIDATE_PROFILE_VERSION, STRING_MEDIUM_MAX_LENGTH } from "@matchwire/schema";
import {
  scenePersonByEmail,
  seedApplicationWithSlot,
  seedScenePublishedJob,
} from "../helpers/candidate-seed";
import { withDb } from "../helpers/db";
import { expectFieldRefusal } from "../helpers/field-refusal";
import { expectHydrated } from "../helpers/hydration";
import { expectCatalogueTagFolds, expectTypedValuesFold } from "../helpers/typed-value-fold";
import {
  personByEmail,
  seedStaffAccount,
  seedStaffInvitation,
  staffSignInWalk,
} from "../helpers/session";
import { isolateRateLimitBucket } from "../helpers/rate-limit";

// Each scenario signs in from an address of its own (helpers/rate-limit.ts).
test.beforeEach(async ({ page }) => {
  await isolateRateLimitBucket(page);
});

// Use an English browser to distinguish native validation from the Japanese UI.

test.describe.configure({ mode: "serial" });
const suffix = randomUUID().slice(0, 8);
const staffEmail = `form-locale-staff-${suffix}@example.com`;
const inviteeEmail = `form-locale-invitee-${suffix}@example.com`;

async function expectEntranceHydrated(page: Page): Promise<void> {
  await expect(page.getByTestId("entrance-frame")).toHaveAttribute("data-hydrated", "true");
}

/** The ja UI under the en-US browser: the locale cookie wins (ADR-0099). */
async function useJapaneseUi(page: Page): Promise<void> {
  expect(await page.evaluate(() => navigator.language)).toBe("en-US");
  await page
    .context()
    .addCookies([{ name: "mw_locale", value: "ja", domain: "localhost", path: "/" }]);
}

test("/org/signin shows Japanese field errors for missing or malformed email and missing password", async ({
  page,
}) => {
  await withDb((client) => seedStaffAccount(client, staffEmail, "Alex Hart"));
  await useJapaneseUi(page);
  await page.goto("/org/signin");
  await expectEntranceHydrated(page);
  await expect(page.locator("html")).toHaveAttribute("lang", "ja");

  const email = page.getByTestId("org-signin-email");
  await page.getByTestId("org-signin-continue").click();
  await expectFieldRefusal(
    email,
    page.getByTestId("org-signin-email-error"),
    "有効なメールアドレスを入力してください。",
  );
  await expect(page).toHaveURL("/org/signin");
  await expect(page.getByTestId("org-signin-error")).toHaveCount(0);

  // Typing clears the sentence; a shapeless address meets it again.
  await email.fill("nobody");
  await expect(page.getByTestId("org-signin-email-error")).toHaveCount(0);
  await page.getByTestId("org-signin-continue").click();
  await expectFieldRefusal(
    email,
    page.getByTestId("org-signin-email-error"),
    "有効なメールアドレスを入力してください。",
    { empty: false },
  );

  await email.fill(staffEmail);
  await page.getByTestId("org-signin-continue").click();
  const password = page.getByTestId("org-signin-password");
  await expect(password).toBeVisible();
  await page.getByTestId("org-signin-submit").click();
  await expectFieldRefusal(
    password,
    page.getByTestId("org-signin-password-error"),
    "パスワードを入力してください。",
  );
  await expect(page.getByTestId("org-signin-error")).toHaveCount(0);

  // The walk completes: the staff session the later faces need.
  await staffSignInWalk(page, staffEmail);
});

test("staff invitations show Japanese field errors for missing names and missing or short passwords", async ({
  page,
}) => {
  await useJapaneseUi(page);
  await staffSignInWalk(page, staffEmail);
  const inviter = await personByEmail(staffEmail);
  const path = await withDb((client) =>
    seedStaffInvitation(client, {
      email: inviteeEmail,
      role: "member",
      invitedByPersonId: inviter.id,
    }),
  );
  // The walk never accepts the invitation, so it would stay pending in the
  // one shared organization, and the org journey's invites tab assumes only
  // its own invitations are pending. Remove the row the seed wrote, pass or fail.
  try {
    await page.goto(path);
    await expectEntranceHydrated(page);
    await expect(page.locator("html")).toHaveAttribute("lang", "ja");

    const name = page.getByTestId("org-invite-name");
    const password = page.getByTestId("org-invite-password");
    await page.getByTestId("org-invite-submit").click();
    await expectFieldRefusal(
      name,
      page.getByTestId("org-invite-name-error"),
      "表示名を入力してください。",
    );
    await expect(page.getByTestId("org-invite-error")).toHaveCount(0);

    await name.fill("Morgan Lee");
    await page.getByTestId("org-invite-submit").click();
    await expectFieldRefusal(
      password,
      page.getByTestId("org-invite-password-error"),
      "パスワードを入力してください。",
    );

    // Under eight characters reaches the action, which binds the same field.
    await password.fill("short");
    await page.getByTestId("org-invite-submit").click();
    await expectFieldRefusal(
      password,
      page.getByTestId("org-invite-password-error"),
      "パスワードは8文字以上にしてください。",
      // The action's refusal: no focus move, and `minLength` keeps the browser's
      // own (unshown) sentence on the short value.
      { focused: false, empty: false },
    );
    await expect(page.getByTestId("org-invite-error")).toHaveCount(0);
    await expect(page).toHaveURL(path);
  } finally {
    await withDb((client) =>
      client.query("DELETE FROM org_staff_invitations WHERE email = $1", [inviteeEmail]),
    );
  }
});

test("interview proposals flag the missing date and then the missing start time in Japanese", async ({
  page,
}) => {
  await useJapaneseUi(page);
  await staffSignInWalk(page, staffEmail);
  const staff = await scenePersonByEmail(staffEmail);
  const threadId = await withDb(async (client) => {
    const candidateEmail = `form-locale-candidate-${suffix}@example.com`;
    await client.query("INSERT INTO persons (name, email, resume) VALUES ($1, $2, $3)", [
      "Robin West",
      candidateEmail,
      JSON.stringify({
        schemaVersion: CANDIDATE_PROFILE_VERSION,
        basics: { name: "Robin West" },
      }),
    ]);
    const candidate = await scenePersonByEmail(candidateEmail);
    const jobId = await seedScenePublishedJob({
      organizationId: staff.organizationId,
      title: `Form Locale ${suffix}`,
      description: "E2E form validation posting.",
    });
    const thread = (
      await client.query<{ id: string }>(
        "INSERT INTO threads (organization_id, subject_kind, subject_ref) VALUES ($1, 'job', $2) RETURNING id",
        [staff.organizationId, jobId],
      )
    ).rows[0]?.id as string;
    await client.query(
      `INSERT INTO thread_topics (organization_id, thread_id, kind, ref, opened_at)
       SELECT organization_id, id, 'job', subject_ref, created_at FROM threads WHERE id = $1`,
      [thread],
    );
    await client.query(
      `INSERT INTO thread_participants (organization_id, thread_id, person_id, role)
         VALUES ($1, $2, $3, 'candidate'), ($1, $2, $4, 'employer')`,
      [staff.organizationId, thread, candidate.id, staff.id],
    );
    await client.query(
      `INSERT INTO messages (organization_id, thread_id, sender_person_id, body)
         VALUES ($1, $2, $3, 'We would like to discuss your experience.')`,
      [staff.organizationId, thread, staff.id],
    );
    // Both sides `interested` — the pair folds MUTUAL, which opens the slot form.
    await client.query(
      `INSERT INTO interests
         (organization_id, provenance, occurred_at, actor_token, direction, person_token, job_id, kind)
       VALUES
         ($1, 'provided', now() - interval '2 minutes', $2, 'job_to_person', $3, $4, 'interested'),
         ($1, 'provided', now() - interval '1 minute', $3, 'person_to_job', $3, $4, 'interested')`,
      [staff.organizationId, staff.subjectToken, candidate.subjectToken, jobId],
    );
    return thread;
  });

  await page.goto(`/messages/${threadId}`);
  await expectHydrated(page);
  await expect(page.locator("html")).toHaveAttribute("lang", "ja");
  const form = page.getByTestId("thread-slot-propose-form");
  await expect(form).toBeVisible();
  const date = page.getByTestId("thread-slot-propose-date");
  const start = page.getByTestId("thread-slot-propose-start");
  await page.getByTestId("thread-slot-propose").click();
  await expectFieldRefusal(
    date,
    page.getByTestId("thread-slot-propose-date-error"),
    "開始日時を入力してください。",
  );
  await expect(page.getByTestId("thread-slot-propose-start-error")).toHaveCount(0);
  await expect(page.getByTestId("message-error")).toHaveCount(0);

  const tomorrow = new Date(Date.now() + 24 * 60 * 60 * 1000);
  await date.fill(
    `${tomorrow.getFullYear()}-${String(tomorrow.getMonth() + 1).padStart(2, "0")}-${String(tomorrow.getDate()).padStart(2, "0")}`,
  );
  await expect(page.getByTestId("thread-slot-propose-date-error")).toHaveCount(0);
  await page.getByTestId("thread-slot-propose").click();
  await expectFieldRefusal(
    start,
    page.getByTestId("thread-slot-propose-start-error"),
    "開始日時を入力してください。",
  );
  await expect(page.getByTestId("message-error")).toHaveCount(0);
  await expect(page.getByTestId("thread-slots-empty")).toBeVisible();
});

test("/company shows Japanese field errors for missing or insecure URLs without a section banner", async ({
  page,
}) => {
  await useJapaneseUi(page);
  await staffSignInWalk(page, staffEmail);
  await page.goto("/company");
  await expectHydrated(page);
  await expect(page.locator("html")).toHaveAttribute("lang", "ja");
  const url = page.getByTestId("company-link-url");
  await page.getByTestId("company-link-add").click();
  await expectFieldRefusal(
    url,
    page.getByTestId("company-link-url-error"),
    "URLはhttps:// … の形で入れてください。",
  );
  await expect(page.getByTestId("company-links-error")).toHaveCount(0);

  // Typing clears it; a non-https value meets the same sentence.
  await url.fill("http://example.com/");
  await expect(page.getByTestId("company-link-url-error")).toHaveCount(0);
  await page.getByTestId("company-link-add").click();
  await expectFieldRefusal(
    url,
    page.getByTestId("company-link-url-error"),
    "URLはhttps:// … の形で入れてください。",
  );
  await expect(page.getByTestId("company-link-row")).toHaveCount(0);
});

test("the candidate room wraps both maximum-length material requests and the planned tag in English", async ({
  page,
}) => {
  await staffSignInWalk(page, staffEmail);
  const staff = await personByEmail(staffEmail);
  const candidateEmail = `form-locale-material-${suffix}@example.com`;
  await withDb((client) =>
    client.query("INSERT INTO persons (name, email, resume) VALUES ($1, $2, $3)", [
      "Jamie Hall",
      candidateEmail,
      JSON.stringify({ schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name: "Jamie Hall" } }),
    ]),
  );
  const candidate = await scenePersonByEmail(candidateEmail);
  const jobId = await seedScenePublishedJob({
    organizationId: staff.organizationId,
    title: `Form Locale Material ${suffix}`,
  });
  // The pair's candidacy is the relationship container the request hand asks under.
  await seedApplicationWithSlot({ candidate, jobId });
  // One request a colleague sent and one the posting declares for a later
  // stage, each with content at the field's limit: the room draws a row for
  // either only when the pair has one, and a row that hides what it cannot
  // hold cuts content this long at any number of lines.
  const longest = "".padEnd(
    STRING_MEDIUM_MAX_LENGTH,
    "Please share examples of your work from the last three years. ",
  );
  const requestId = await withDb(async (client) => {
    await client.query("UPDATE jobs SET posting = posting || $2::jsonb WHERE id = $1", [
      jobId,
      JSON.stringify({
        materialRequirements: [
          { kind: "other", detail: longest, stage: "interview_passed", necessity: "optional" },
        ],
      }),
    ]);
    const request = (
      await client.query<{ id: string }>(
        `INSERT INTO material_requests (organization_id, job_id, person_id, origin, kind, detail)
           VALUES ($1, $2, $3, 'adhoc', 'other', $4)
         RETURNING id`,
        [staff.organizationId, jobId, candidate.id, longest],
      )
    ).rows[0];
    if (request === undefined) throw new Error("material request seed failed");
    return request.id;
  });

  await page.goto(`/candidates/${candidate.id}?job=${jobId}`);
  await expectHydrated(page);
  await expect(page.locator("html")).toHaveAttribute("lang", "en");
  await expect(page.getByTestId("room-material-requests")).toBeVisible();
  await expectTypedValuesFold(page, ["room-request-name", "room-declaration-name"], requestId);
  await expectCatalogueTagFolds(page, ["room-declaration-planned-tag"]);
});

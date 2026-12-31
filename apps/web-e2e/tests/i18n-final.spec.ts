import { randomUUID } from "node:crypto";
import { futureSlotStart } from "@matchwire/db/testing/dates";
import { expect, type Page, test } from "@playwright/test";
import { seedApplicationGrant, withDb } from "../helpers/db";
import { personByEmail, seedStaffAccount, signIn, signInStaff } from "../helpers/session";
import { seedThreadWorkstate } from "../helpers/workstate-seed";
import { CANDIDATE_PROFILE_VERSION, JOB_POSTING_VERSION } from "@matchwire/schema";

/** Final cross-realm acceptance for the four-locale i18n contract. */
test.describe.configure({ mode: "serial" });

const suffix = randomUUID().slice(0, 8);
const viewerEmail = `i18n-final-${suffix}@example.com`;
const viewerName = `I18n Viewer ${suffix}`;
const candidateName = `I18n Candidate ${suffix}`;
const jobTitle = `I18n Final ${suffix}`;
const messageBody = `i18n fixture message ${suffix}`;
// The confirmed slot must stay in the future on every run (ADR-0140): derive it
// from the run's clock. The fixed 05:00Z time of day is 14:00 in the viewer's
// seeded Asia/Tokyo zone, keeping the HH:mm side of the label deterministic;
// the calendar day and weekday derive per locale in interviewLabel below.
const interviewStartsAt = futureSlotStart(3);
const interviewEndsAt = new Date(interviewStartsAt.getTime() + 60 * 60 * 1000);
const viewerTimeZone = "Asia/Tokyo";

/** The calendar year of `instant` on the viewer's wall calendar. */
function viewerYear(instant: Date): string {
  return new Intl.DateTimeFormat("en-US", { timeZone: viewerTimeZone, year: "numeric" }).format(
    instant,
  );
}

/**
 * The spec'd slot-label shape `M/D(weekday)HH:mm` (weekday follows the locale,
 * both read in the viewer's zone), derived from the SAME instant as the seed —
 * never a second literal (ADR-0140 (c)). A slot in another year than today, as
 * in the last days of December, carries its year: `M/D/YYYY` in English and
 * `YYYY/M/D` in the other three languages.
 */
function interviewLabel(locale: Locale): string {
  const parts: Partial<Record<Intl.DateTimeFormatPartTypes, string>> = Object.fromEntries(
    new Intl.DateTimeFormat(locale, {
      timeZone: viewerTimeZone,
      month: "numeric",
      day: "numeric",
      weekday: "short",
    })
      .formatToParts(interviewStartsAt)
      .map((part) => [part.type, part.value]),
  );
  const time = new Intl.DateTimeFormat("en-US", {
    timeZone: viewerTimeZone,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).format(interviewStartsAt);
  const year = viewerYear(interviewStartsAt);
  let date = `${parts.month}/${parts.day}`;
  if (year !== viewerYear(new Date())) {
    date = locale === "en" ? `${date}/${year}` : `${year}/${date}`;
  }
  return `${date}(${parts.weekday})${time}`;
}

type Locale = "en" | "ja" | "zh-Hans" | "zh-Hant";

// Start in a different language from both the English browser and the shared viewer after sign-in.
const locales: readonly Locale[] = ["zh-Hans", "en", "ja", "zh-Hant"];
const expected = {
  en: {
    candidateNav: "Search",
    jobs: "Jobs",
    candidacyState: "Interviewing",
    messages: "Messages",
    salary: "$123,456–$234,567",
  },
  ja: {
    candidateNav: "探す",
    jobs: "求人",
    candidacyState: "面接中",
    messages: "メッセージ",
    salary: "$123,456〜$234,567",
  },
  "zh-Hans": {
    candidateNav: "搜索",
    jobs: "职位",
    candidacyState: "面试中",
    messages: "消息",
    salary: "US$123,456–US$234,567",
  },
  "zh-Hant": {
    candidateNav: "搜尋",
    jobs: "職缺",
    candidacyState: "面試中",
    messages: "訊息",
    salary: "US$123,456–US$234,567",
  },
} as const;

let viewerId = "";
let jobId = "";
let candidacyId = "";
let threadId = "";

function resourceChain(locale: Locale): string {
  return locale === "en" ? "en" : `${locale},en`;
}

async function storedLocale(): Promise<string> {
  return await withDb(async (client) => {
    const row = (
      await client.query<{ locale: string }>("SELECT locale FROM persons WHERE id = $1", [viewerId])
    ).rows[0];
    if (row === undefined) throw new Error("i18n viewer disappeared");
    return row.locale;
  });
}

async function assertLocale(page: Page, locale: Locale): Promise<void> {
  await expect(page.locator("html")).toHaveAttribute("lang", locale);
  await expect(page.locator("html")).toHaveAttribute("data-i18n-resources", resourceChain(locale));
}

async function cookieLocale(page: Page): Promise<string | undefined> {
  return (await page.context().cookies()).find((cookie) => cookie.name === "mw_locale")?.value;
}

/** Candidate locale choices live in the avatar menu's inline disclosure. */
async function chooseCandidateLocale(page: Page, locale: Locale): Promise<void> {
  await expect(page.getByTestId("shell-header")).toHaveAttribute("data-hydrated", "true");
  await page.getByTestId("shell-context-trigger").click();
  await page.getByTestId("shell-language-toggle").click();
  await page.getByTestId(`shell-locale-option-${locale}`).click();
  await assertLocale(page, locale);
}

/** The staff menu keeps its inline language disclosure (no settings modal). */
async function chooseStaffLocale(page: Page, locale: Locale): Promise<void> {
  await expect(page.getByTestId("shell-header")).toHaveAttribute("data-hydrated", "true");
  await page.getByTestId("shell-context-trigger").click();
  await page.getByTestId("shell-language-toggle").click();
  await page.getByTestId(`shell-locale-option-${locale}`).click();
  await assertLocale(page, locale);
}

async function seedFixture(organizationId: string): Promise<void> {
  await withDb(async (client) => {
    await client.query("UPDATE persons SET time_zone = 'Asia/Tokyo' WHERE id = $1", [viewerId]);
    // The viewer is assigned the seeded thread below, and the writer refuses an
    // assignee who is off the organization roster. Take the roster row from the
    // same door the staff sign-in later takes (idempotent both ways) rather than
    // writing a membership by hand: the seed then holds only states the product
    // can produce. `signInStaff` in the next serial test re-enters this and
    // finds everything already there.
    await seedStaffAccount(client, viewerEmail, viewerName);
    const job = await client.query<{ id: string }>(
      `INSERT INTO jobs (organization_id, title, posting, published_at)
       VALUES ($1, $2, $3, '2026-07-19T00:00:00Z') RETURNING id`,
      [
        organizationId,
        jobTitle,
        JSON.stringify({
          schemaVersion: JOB_POSTING_VERSION,
          title: jobTitle,
          description: `i18n final posting ${suffix}`,
          hiringOrganization: { name: `I18n Org ${suffix}` },
          baseSalary: { currency: "USD", min: 123456, max: 234567, unit: "YEAR" },
        }),
      ],
    );
    jobId = job.rows[0]?.id ?? "";
    if (jobId === "") throw new Error("job seed failed");

    const requisition = await client.query<{ id: string }>(
      "INSERT INTO requisitions (organization_id, job_id) VALUES ($1, $2) RETURNING id",
      [organizationId, jobId],
    );
    const candidacy = await client.query<{ id: string }>(
      `INSERT INTO candidacies
         (organization_id, requisition_id, person_id, state, applied_at, state_changed_at)
       VALUES ($1, $2, $3, 'interviewing',
               '2026-07-18T00:00:00Z', '2026-07-19T00:00:00Z') RETURNING id`,
      [organizationId, requisition.rows[0]?.id, viewerId],
    );
    await seedApplicationGrant(client, organizationId, viewerId);
    candidacyId = candidacy.rows[0]?.id ?? "";
    if (candidacyId === "") throw new Error("candidacy seed failed");
    await client.query(
      `INSERT INTO interview_slots
         (organization_id, candidacy_id, starts_at, ends_at, status, confirmed_by_person_id, confirmed_at)
       VALUES ($1, $2, $3, $4, 'confirmed', $5, '2026-07-19T00:00:00Z')`,
      [organizationId, candidacyId, interviewStartsAt, interviewEndsAt, viewerId],
    );

    const candidate = await client.query<{ id: string }>(
      `INSERT INTO persons (name, email, resume)
       VALUES ($1, $2, $3) RETURNING id`,
      [
        candidateName,
        `i18n-thread-candidate-${suffix}@example.com`,
        JSON.stringify({
          schemaVersion: CANDIDATE_PROFILE_VERSION,
          basics: { name: candidateName },
        }),
      ],
    );
    const candidateId = candidate.rows[0]?.id;
    const thread = await client.query<{ id: string }>(
      "INSERT INTO threads (organization_id, subject_kind, subject_ref) VALUES ($1, 'job', $2) RETURNING id",
      [organizationId, jobId],
    );
    threadId = thread.rows[0]?.id ?? "";
    // The chat's first topic opens at its birth (one chat per company, jobs as topics).
    await client.query(
      `INSERT INTO thread_topics (organization_id, thread_id, kind, ref, opened_at)
       SELECT organization_id, id, 'job', subject_ref, created_at FROM threads WHERE id = $1`,
      [threadId],
    );
    if (candidateId === undefined || threadId === "") throw new Error("thread seed failed");
    await client.query(
      `INSERT INTO thread_participants (organization_id, thread_id, person_id, role)
       VALUES ($1, $2, $3, 'candidate'), ($1, $2, $4, 'employer')`,
      [organizationId, threadId, candidateId, viewerId],
    );
    await client.query(
      `INSERT INTO messages (organization_id, thread_id, sender_person_id, body, created_at)
       VALUES ($1, $2, $3, $4, '2026-07-19T00:00:00Z')`,
      [organizationId, threadId, candidateId, messageBody],
    );
  });
  // Through the writer, outside the raw-pg block: it takes a Drizzle client.
  await seedThreadWorkstate({ organizationId, threadId, assigneePersonId: viewerId });
}

test("candidate selector cycles four locales and persists the person setting", async ({ page }) => {
  test.setTimeout(240_000);
  await signIn(page, viewerEmail, viewerName);
  const viewer = await personByEmail(viewerEmail);
  viewerId = viewer.id;
  await seedFixture(viewer.organizationId);
  await page.goto(`/search/${jobId}`);

  await page.getByTestId("shell-context-trigger").click();
  await page.getByTestId("shell-language-toggle").click();
  await expect(page.locator('[data-testid^="shell-locale-option-"]')).toHaveCount(4);
  await page.keyboard.press("Escape");
  for (const locale of locales) {
    await chooseCandidateLocale(page, locale);
    await expect.poll(() => cookieLocale(page)).toBe(locale);
    await expect.poll(storedLocale).toBe(locale);
    await expect(page.getByTestId("shell-nav").locator('a[href="/search"]')).toHaveText(
      expected[locale].candidateNav,
    );
    await expect(page.getByTestId("posting-title")).toHaveText(jobTitle);
    await expect(page.getByTestId("posting-facts")).toContainText(expected[locale].salary);
    await page.reload();
    await assertLocale(page, locale);
    await expect.poll(() => cookieLocale(page)).toBe(locale);
    await expect.poll(storedLocale).toBe(locale);
    await expect(page.getByTestId("posting-title")).toHaveText(jobTitle);
    await expect(page.getByTestId("shell-nav").locator('a[href="/search"]')).toHaveText(
      expected[locale].candidateNav,
    );
    await expect(page.getByTestId("posting-facts")).toContainText(expected[locale].salary);
  }
  await chooseCandidateLocale(page, "ja");
  await expect.poll(storedLocale).toBe("ja");
});

test("staff selector persists the viewer's locale and four employer surfaces render", async ({
  page,
}) => {
  test.setTimeout(300_000);
  await signInStaff(page, viewerEmail, viewerName);
  for (const locale of locales) {
    await page.goto("/jobs");
    await chooseStaffLocale(page, locale);
    await expect.poll(() => cookieLocale(page)).toBe(locale);
    await expect.poll(storedLocale).toBe(locale);
    await expect(page.getByRole("heading", { level: 1 })).toContainText(expected[locale].jobs);
    await expect(page.getByTestId(`job-link-${jobId}`)).toContainText(jobTitle);
    await page.reload();
    await assertLocale(page, locale);
    await expect.poll(() => cookieLocale(page)).toBe(locale);
    await expect.poll(storedLocale).toBe(locale);
    await expect(page.getByTestId(`job-link-${jobId}`)).toContainText(jobTitle);

    await page.goto(`/jobs/${jobId}/pipeline/${candidacyId}`);
    await assertLocale(page, locale);
    await expect(page.getByTestId("candidacy-state")).toHaveText(expected[locale].candidacyState);
    await expect(page.getByTestId("candidacy-person-name")).toContainText(viewerName);

    await page.goto(`/messages/${threadId}`);
    await assertLocale(page, locale);
    await expect(page.getByRole("heading", { level: 1 })).toContainText(expected[locale].messages);
    await expect(page.getByTestId("thread-topic")).toContainText(jobTitle);
    await expect(page.getByTestId("thread-messages")).toContainText(messageBody);
  }
});

test("a fresh Chinese region resolves to the canonical script without writing a cookie", async ({
  browser,
}, testInfo) => {
  const baseURL = testInfo.project.use.baseURL;
  if (typeof baseURL !== "string") throw new Error("e2e baseURL is required");
  // One region through the real page; the region table itself is the
  // locale resolver's unit test.
  const [browserLocale, resolved, anchor] = ["zh-HK", "zh-Hant", "登入"] as const;
  const context = await browser.newContext({ baseURL, locale: browserLocale });
  const page = await context.newPage();
  await page.goto("/signin");
  await assertLocale(page, resolved);
  await expect(page.getByTestId("signin-submit")).toHaveText(anchor);
  expect((await context.cookies()).some((cookie) => cookie.name === "mw_locale")).toBe(false);
  await context.close();
});

test("fixed Intl values follow the active locale on real pages", async ({ page }, testInfo) => {
  test.setTimeout(180_000);
  const baseURL = testInfo.project.use.baseURL;
  if (typeof baseURL !== "string") throw new Error("e2e baseURL is required");
  await signInStaff(page, viewerEmail, viewerName);
  for (const locale of locales) {
    await page.context().addCookies([{ name: "mw_locale", value: locale, url: baseURL }]);
    // Check the displayed zone independently of the browser locale.
    await page.goto(`/jobs/${jobId}/pipeline/${candidacyId}`);
    await expect(page.getByTestId("candidacy-timeline")).toContainText(interviewLabel(locale));
  }
});

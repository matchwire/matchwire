import { randomUUID } from "node:crypto";
import { expect, type Page, test } from "@playwright/test";
import { expectHeadingOutline } from "../helpers/heading-outline";
import { expectHydrated } from "../helpers/hydration";
import { signInStaff } from "../helpers/session";

const NIL = "00000000-0000-0000-0000-000000000000";
const STAFF_TITLE = /^.+ — matchwire$/;

async function signInMember(page: Page): Promise<void> {
  const suffix = randomUUID().slice(0, 8);
  await signInStaff(page, `error-faces-${suffix}@example.com`, "Error Faces");
}

test("every staff page and every not-found face names itself in the tab (AC9)", async ({
  page,
}) => {
  test.setTimeout(180_000);
  await signInMember(page);
  await page.goto("/org");
  await expect(page).toHaveTitle("Home — matchwire");
  const paths = [
    ["/jobs", 200],
    ["/pools", 200],
    ["/messages", 200],
    ["/company", 200],
    ["/report", 200],
    ["/org/calendar", 200],
    ["/org/decisions", 200],
    ["/evaluation-requests", 200],
    // An admin's pages, refused to this member.
    ["/org/profile", 403],
    ["/org/members", 403],
    ["/org/auth", 403],
    ["/no-such-page", 404],
    [`/candidates/${NIL}`, 404],
    [`/org/decisions/advance/${NIL}`, 404],
    // A missing job lands on the job list.
    [`/jobs/${NIL}`, 200],
  ] as const;
  for (const [path, status] of paths) {
    const response = await page.goto(path);
    expect(response?.status(), path).toBe(status);
    await expect(page, path).toHaveTitle(STAFF_TITLE);
    // A page that opened names itself, never the error face's title.
    if (status === 200) {
      await expect(page, path).not.toHaveTitle(/^(Error|Not found|No access) — /);
    }
  }
});

test("the catch-all 404 is the one face with its title, not the bare number (AC3, AC10)", async ({
  page,
}) => {
  await signInMember(page);
  const response = await page.goto("/no-such-page");
  expect(response?.status()).toBe(404);
  await expect(page).toHaveTitle("Not found — matchwire");
  await expectHeadingOutline(page);
});

test("a missing candidate is a titled face with the ways back to On hand and home (AC6, AC10)", async ({
  page,
}) => {
  await signInMember(page);
  const response = await page.goto(`/candidates/${NIL}`);
  expect(response?.status()).toBe(404);
  await expect(page).toHaveTitle("Not found — matchwire");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Candidate not found");
  await expect(page.getByTestId("back-to-candidates")).toHaveAttribute("href", "/pools");
  await expect(page.getByRole("link", { name: "Back to home" })).toHaveAttribute("href", "/org");
  await expectHeadingOutline(page);
  await expectHydrated(page);
  await page.getByTestId("back-to-candidates").click();
  await expect(page).toHaveURL(/\/pools$/);
});

test("a missing decision is a titled face whose h1 never carries the tab title (AC7, AC10)", async ({
  page,
}) => {
  await signInMember(page);
  const response = await page.goto(`/org/decisions/advance/${NIL}`);
  expect(response?.status()).toBe(404);
  await expect(page).toHaveTitle("Not found — matchwire");
  const heading = page.getByRole("heading", { level: 1 });
  await expect(heading).toBeVisible();
  await expect(heading).not.toContainText("— matchwire");
  await expect(page.getByTestId("decision-not-found")).toBeVisible();
  await expect(page.getByTestId("back-to-decisions")).toHaveAttribute("href", "/org/decisions");
  await expectHeadingOutline(page);
});

// The faces drawn by a boundary that is not a shell's: the
// root boundary for the pages outside both shells — in this lane neither
// self-serve sign-up nor a legal notice is configured, so both entrances are
// a 404 — and the thread pane's own boundary inside the staff shell.
for (const path of ["/org/signup", "/legal-notice"]) {
  test(`${path}, closed in this lane, names its not-found face in the tab before sign-in`, async ({
    page,
  }) => {
    const response = await page.goto(path);
    expect(response?.status()).toBe(404);
    await expect(page).toHaveTitle("Not found — matchwire");
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Page not found");
  });
}

test("a missing thread names its not-found face in the tab, and the inbox keeps its own", async ({
  page,
}) => {
  await signInMember(page);
  const response = await page.goto(`/messages/${NIL}`);
  expect(response?.status()).toBe(404);
  await expect(page).toHaveTitle("Not found — matchwire");
  await expect(page.getByRole("heading", { name: "Page not found" })).toBeVisible();
  await page.goto("/messages");
  await expect(page).toHaveTitle("Messages — matchwire");
});

test("a job that cannot be shown lands on the list with the notice once (AC8)", async ({
  page,
}) => {
  test.setTimeout(180_000);
  await signInMember(page);
  const notice = page.getByTestId("jobs-missing-notice");
  const targets = [
    `/jobs/${NIL}`,
    "/jobs/not-a-uuid",
    `/jobs/${NIL}/brief`,
    `/jobs/${NIL}/public-preview`,
  ];
  for (const target of targets) {
    await page.goto(target);
    await expect(page, target).toHaveURL(/\/jobs$/);
    await expect(notice, target).toHaveText(
      "That job was not found. The link may be out of date, or the job is not one you can open.",
    );
    await page.reload();
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Jobs");
    await expect(notice, `${target} after reload`).toHaveCount(0);
  }
});

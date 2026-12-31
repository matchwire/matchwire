import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import {
  scenePersonByEmail,
  seedProfileSkills,
  seedProfileWork,
  seedReportState,
} from "../helpers/candidate-seed";
import { withDb } from "../helpers/db";
import { signIn } from "../helpers/session";

async function onboardedAt(personId: string): Promise<string | null> {
  return await withDb(async (client) => {
    const row = (
      await client.query<{ onboarded_at: string | null }>(
        "SELECT onboarded_at FROM persons WHERE id = $1",
        [personId],
      )
    ).rows[0];
    if (row === undefined) throw new Error("person disappeared");
    return row.onboarded_at;
  });
}

test("Completing onboarding records the time and keeps the candidate on the home page", async ({
  page,
}) => {
  test.setTimeout(120_000);
  const suffix = randomUUID().slice(0, 8);
  const email = `ready-complete-${suffix}@example.com`;
  await signIn(page, email, "Ready Candidate", { onboarded: false });
  const candidate = await scenePersonByEmail(email);
  // The eligibility gate is a written profile: one work entry (+ conditions).
  await seedProfileWork({ candidate });
  await seedReportState({ candidate, state: "quiet" });

  await page.goto("/ready");
  await expect(page).toHaveURL(/\/ready$/);
  await expect(page.getByTestId("onboarding-ready")).toBeVisible();
  await expect(page.getByTestId("ready-intent-line")).toHaveCount(0);
  // This lane has neither a public endpoint nor a guide.
  const connect = page.getByTestId("ready-connect");
  await expect(connect).toBeVisible();
  await expect(connect.getByTestId("mcp-url-pending")).toBeVisible();
  await expect(connect.getByTestId("connect-steps-claude")).toHaveCount(0);
  const tracks = async () =>
    connect.evaluate((el) => getComputedStyle(el).gridTemplateColumns.split(" "));
  await expect.poll(async () => (await tracks()).length).toBe(2);
  const wide = await tracks();
  expect(wide[0]).toMatch(/px$/);
  expect(wide[1]).toBe(wide[0]);
  await page.setViewportSize({ width: 980, height: 720 });
  await expect.poll(async () => (await tracks()).length).toBe(1);
  await page.setViewportSize({ width: 1280, height: 720 });
  await expect.poll(async () => (await tracks()).length).toBe(2);

  // Completion: the footer POST stamps persons.onboarded_at and lands home.
  expect(await onboardedAt(candidate.id)).toBeNull();
  await expect(page.getByTestId("shell-header")).toHaveAttribute("data-hydrated", "true");
  await page.getByTestId("onboarding-ready-home").click();
  await expect(page).toHaveURL("/");
  await expect.poll(() => onboardedAt(candidate.id)).not.toBeNull();

  // Onboarded: paths outside the onboarding allowlist stop bouncing to /profile.
  await page.goto("/reports");
  await expect(page).toHaveURL(/\/reports$/);
});

test("Skipping work history leads to the home page with guidance after onboarding", async ({
  page,
}) => {
  test.setTimeout(120_000);
  const suffix = randomUUID().slice(0, 8);
  const email = `ready-skip-${suffix}@example.com`;
  await signIn(page, email, "Ready Skip", { onboarded: false });
  const candidate = await scenePersonByEmail(email);

  // /profile with zero work entries: no disabled button, the skip link is live.
  await expect(page).toHaveURL(/\/profile$/);
  const skip = page.getByTestId("onboarding-profile-skip");
  await expect(skip).toBeVisible();
  await expect(page.getByTestId("onboarding-profile-skip-note")).toBeVisible();
  await skip.click();
  await expect(page).toHaveURL(/\/conditions$/);

  await page.getByTestId("onboarding-conditions-skip").click();
  await expect(page).toHaveURL(/\/ready$/);
  await expect(page.getByRole("heading", { name: "You're ready" })).toBeVisible();
  await expect(page.getByTestId("ready-connect")).toBeVisible();

  // Completion stamps onboarded_at with zero work entries and lands home.
  expect(await onboardedAt(candidate.id)).toBeNull();
  await expect(page.getByTestId("shell-header")).toHaveAttribute("data-hydrated", "true");
  await page.getByTestId("onboarding-ready-home").click();
  await expect(page).toHaveURL("/");
  await expect.poll(() => onboardedAt(candidate.id)).not.toBeNull();

  // Home's decision zone shows the deterministic no-material guidance.
  await expect(page.getByTestId("home-no-material")).toBeVisible();
  await expect(page.getByTestId("home-no-material-write")).toBeVisible();
});

test("A work entry changes the profile action from skipping to continuing, while skills alone do not", async ({
  page,
}) => {
  test.setTimeout(120_000);
  const suffix = randomUUID().slice(0, 8);
  const email = `ready-next-${suffix}@example.com`;
  await signIn(page, email, "Ready Next", { onboarded: false });
  const candidate = await scenePersonByEmail(email);

  // Skills alone cannot make the profile eligible for matching.
  await seedProfileSkills({ candidate });
  await page.goto("/profile");
  await expect(page).toHaveURL(/\/profile$/);
  await expect(page.getByTestId("onboarding-profile-skip")).toBeVisible();
  await expect(page.getByTestId("onboarding-profile-skip-note")).toBeVisible();
  await expect(page.getByTestId("onboarding-profile-next")).toHaveCount(0);

  // One work entry flips the ONE gate: the forward link appears and lands on /conditions.
  await seedProfileWork({ candidate });
  await page.reload();
  const next = page.getByTestId("onboarding-profile-next");
  await expect(next).toBeVisible();
  await expect(page.getByTestId("onboarding-profile-skip")).toHaveCount(0);
  await next.click();
  await expect(page).toHaveURL(/\/conditions$/);
});

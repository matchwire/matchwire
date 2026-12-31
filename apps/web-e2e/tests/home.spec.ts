import { expect, test } from "@playwright/test";

// The first e2e (ADR-0057). Its job is to establish and prove the harness runs —
// app start → browser drive → real-DOM assert → evidence — not to test rich UI.
// It asserts the current home route (apps/web/app/routes/home.tsx) renders.
test("home route renders", async ({ page }) => {
  await page.goto("/");
  await expect(page).toHaveTitle("matchwire");
  // Anonymous `/` is the shell-less public landing with the brand lockup and
  // the two sign-in doors.
  await expect(page.getByTestId("home-landing")).toBeVisible();
  await expect(page.getByRole("img", { name: "matchwire" })).toBeVisible();
  await expect(page.getByTestId("shell-header")).toHaveCount(0);
  await expect(page.getByTestId("home-signin-candidate")).toBeVisible();
  await expect(page.getByTestId("home-signin-staff")).toBeVisible();
  // The landing card links to the marketing site because the main site owns
  // the service introduction; the card itself stays minimal and shell-less).
  const aboutSite = page.getByTestId("home-about-site");
  await expect(aboutSite).toBeVisible();
  await expect(aboutSite).toHaveAttribute("href", "https://matchwire.ai/");
  await page.screenshot({ path: "artifacts/home.png", fullPage: true });
});

// React Router appends `_.data` to paths ending in a slash (ADR-0063).
// Check that the server accepts the request the client sends for the root.
test("root data request uses the trailing-slash-aware URL", async ({ request }) => {
  const response = await request.get("/_.data");
  expect(response.status()).toBe(200);
});

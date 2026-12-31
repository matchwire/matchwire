import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import { seedScenePublishedJob } from "../helpers/candidate-seed";
import { expectHeadingOutline } from "../helpers/heading-outline";
import { expectHydrated } from "../helpers/hydration";
import { personByEmail, signInStaff } from "../helpers/session";

test("the entrance and the company-side faces hold one h1 and skip no heading level", async ({
  page,
}) => {
  test.setTimeout(120_000);
  // Anonymous first: the staff sign-in card is the face's only heading.
  await page.goto("/org/signin");
  await expect(page.getByTestId("entrance-frame")).toHaveAttribute("data-hydrated", "true");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Hiring-team log-in");
  await expectHeadingOutline(page);

  const suffix = randomUUID().slice(0, 8);
  const email = `heading-outline-${suffix}@example.com`;
  await signInStaff(page, email, "Outline Staff");
  const { organizationId } = await personByEmail(email);
  const jobId = await seedScenePublishedJob({
    organizationId,
    title: `Heading outline ${suffix}`,
    description: "A job for checking heading levels.",
    orgName: "Acme Inc.",
  });

  for (const url of [
    "/jobs",
    "/jobs/new",
    `/jobs/${jobId}/brief`,
    `/jobs/${jobId}/public-preview`,
    "/company",
    "/company/tell",
  ]) {
    await page.goto(url);
    await expectHydrated(page);
    await expectHeadingOutline(page);
  }

  // The ledger's h1 is the title alone; the count stands beside it.
  await page.goto("/jobs");
  await expectHydrated(page);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Jobs");
  await expect(page.getByTestId("jobs-count")).toBeVisible();
  // The preview's band is a label: the posting's own title is the h1.
  await page.goto(`/jobs/${jobId}/public-preview`);
  await expectHydrated(page);
  // copy-free: the seeded job's title, not catalog copy
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(`Heading outline ${suffix}`);
  await expect(page.getByTestId("public-preview-band").getByRole("heading")).toHaveCount(0);
});

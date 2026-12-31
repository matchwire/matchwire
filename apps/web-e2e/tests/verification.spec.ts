import { randomUUID } from "node:crypto";
import { expect, type Page, test } from "@playwright/test";
import { seedApplicationGrant, surfaceCandidate, withDb } from "../helpers/db";
import { expectExplainChipsReachTouchFloor } from "../helpers/explain-chip-touch";
import {
  personByEmail,
  signIn,
  signInBoth,
  signInStaff,
  signOutViaShell,
} from "../helpers/session";
import { expectTypedValuesFold } from "../helpers/typed-value-fold";
import { CANDIDATE_PROFILE_VERSION } from "@matchwire/schema";

/**
 * Editing verified data invalidates the snapshot on the profile and in the
 * candidate room. A non-member gets 403 on both the room and a verification write.
 * The suite runs serially because it seeds the database directly.
 */

/** Seed a candidate person with a canonical resume (work + skill + current annual salary). */
async function seedCandidate(email: string, name: string): Promise<{ id: string; token: string }> {
  const resume = {
    schemaVersion: CANDIDATE_PROFILE_VERSION,
    basics: { name },
    work: [
      {
        name: "ACME",
        position: "Engineer",
        summary: "Built a payments platform",
        provenance: "provided",
      },
    ],
    // The second skill's name is longer than a phone's row beside its badge
    // and its ×: the pill that carries it has to fold (D-351).
    skills: [
      { name: "TypeScript", provenance: "provided" },
      { name: "Site Reliability Engineering", provenance: "provided" },
    ],
    currentSalary: { currency: "JPY", amount: 8000000, provenance: "provided" },
  };
  return await withDb(async (client) => {
    const result = await client.query<{ id: string; subject_token: string }>(
      `INSERT INTO persons (name, email, resume)
       VALUES ($1, $2, $3) RETURNING id, subject_token`,
      [name, email, JSON.stringify(resume)],
    );
    const row = result.rows[0];
    if (row === undefined) throw new Error("candidate seed failed");
    return { id: row.id, token: row.subject_token };
  });
}

async function signOut(page: Page): Promise<void> {
  // Pair the signout click with the /signin URL assertion before continuing.
  await page.goto("/profile");
  await signOutViaShell(page);
  await expect(page).toHaveURL(/\/signin$/);
}

test("verification badges update across views after edits and non-members cannot verify claims", async ({
  page,
}) => {
  test.setTimeout(240_000);
  const suffix = randomUUID().slice(0, 8);

  const hrEmail = `verif-hr-${suffix}@example.com`;
  await signInBoth(page, hrEmail, "HR Member");
  await expect(page.locator("html")).toHaveAttribute("lang", "en");
  const hr = await personByEmail(hrEmail);
  const candEmail = `verif-cand-${suffix}@example.com`;
  const candidate = await seedCandidate(candEmail, `Verification Candidate ${suffix}`);
  // The verification panel is full-only (ADR-0200): the journey's world has
  // the person's application-derived grant toward HR's organization.
  await withDb(async (client) => {
    await seedApplicationGrant(client, hr.organizationId, candidate.id);
  });
  // The room opens only for a candidate one of the organization's jobs drew.
  await surfaceCandidate(hr.organizationId, candidate.id);

  // --- The detail view shows the claims with their current labels.
  await page.goto(`/candidates/${candidate.id}`);
  await expect(page.getByTestId("verification-panel")).toBeVisible();
  await expect(page.getByTestId("claim-trust-/work/0")).toHaveText("Self-reported");

  // Verifying the work claim updates both the verification panel and the work section.
  await page.getByTestId("verify-/work/0").click();
  await expect(page.getByTestId("claim-trust-/work/0")).toHaveText("Verified");
  await expect(page.getByTestId("detail-trust-work-0")).toHaveText("Verified");
  // The verified badge carries a method and a date, so it is a button: a
  // press opens the two, Escape closes them (D-327).
  await page.getByTestId("detail-trust-work-0").click();
  // copy-free: check the translated method followed by a slash and the current date.
  await expect(page.getByTestId("detail-trust-work-0-explanation")).toHaveText(
    /^.+ \/ \d{4}-\d{2}-\d{2}$/u,
  );
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("detail-trust-work-0-explanation")).toHaveCount(0);
  // The badge in the work row and the one in the verification panel are both
  // that button now: read their touch boxes on the page as it stands (D-327).
  await expectExplainChipsReachTouchFloor(page, ["room-verified-badges"]);

  // Verifying a skill puts the same button inside that skill's pill on the
  // candidate's own profile, read there below.
  await page.getByTestId("verify-/skills/1").click();
  await expect(page.getByTestId("claim-trust-/skills/1")).toHaveText("Verified");

  // Disputing a skill exposes the corresponding needs-confirmation state.
  await page.getByTestId("dispute-/skills/0").click();
  await expect(page.getByTestId("claim-trust-/skills/0")).toHaveText("Needs review");
  await expect(page.getByTestId("detail-trust-skills-0")).toHaveText("Needs review");
  // The room now draws a badge beside the skill's chip: read that the skill's
  // name and the claim's name fold inside their boxes (D-320).
  await expectTypedValuesFold(page, ["room-skill-beside-badge", "verification-claim-label"]);

  // --- The candidate sees the badge on their own /profile.
  await signOut(page);
  await signIn(page, candEmail, "Verification Candidate");
  await expect(page.locator("html")).toHaveAttribute("lang", "en");
  await expect(page.getByTestId("work-trust-0")).toHaveText("Verified");
  await expect(page.getByTestId("skills-trust-0")).toHaveText("Needs review");
  await expect(page.getByTestId("skills-trust-1")).toHaveText("Verified");
  // The skill's pill is a wrapping row: at a phone's width the badge and the
  // × move below the name whole, neither narrower than its words (D-351).
  await expectExplainChipsReachTouchFloor(page, [
    "profile-verified-badge",
    "profile-skill-pill-badge",
  ]);

  // Editing the verified entry invalidates the snapshot and degrades it to self-reported.
  await page.getByTestId("work-edit-0").click();
  await page.getByTestId("work-form-position").fill("Principal Engineer");
  await page.getByTestId("work-form-submit").click();
  // copy-free: job title entered in the work form.
  await expect(page.getByTestId("work-entry-0")).toContainText("Principal Engineer");
  await expect(page.getByTestId("work-trust-0")).toHaveText("Self-reported");

  // --- The room shows the degraded state to a fresh viewer.
  await signOut(page);
  // The degraded snapshot must reach the staff room too, so re-enter as the
  // rostered HR member and read the panel there.
  await signInStaff(page, hrEmail, "HR Member");
  await expect(page.locator("html")).toHaveAttribute("lang", "en");
  await page.goto(`/candidates/${candidate.id}`);
  await expect(page.getByTestId("verification-panel")).toBeVisible();
  await expect(page.getByTestId("claim-trust-/work/0")).toHaveText("Self-reported");

  const outsiderEmail = `verif-outsider-${suffix}@example.com`;
  // `roster: false` IS the non-member gate under test: the screen gate now
  // refuses the membership-less session outright (ADR-0185), so the room
  // never renders — the write seam's own not_org_member stays beneath it
  // as defense in depth.
  await signInBoth(page, outsiderEmail, "Outsider", { roster: false });
  await expect(page.locator("html")).toHaveAttribute("lang", "en");

  // --- A viewer WITHOUT org membership: the room itself answers 403.
  const refused = await page.goto(`/candidates/${candidate.id}`);
  expect(refused?.status()).toBe(403);
  await expect(page.getByTestId("verification-panel")).toHaveCount(0);

  // --- A forged POST refuses at the same gate (403), zero writes.
  const before = await withDb(
    async (client) =>
      (await client.query("SELECT count(*)::int AS n FROM verification_annotations")).rows[0]
        ?.n as number,
  );
  const forged = await page.request.post(`/candidates/${candidate.id}`, {
    form: { _action: "verify-claim", claimPath: "/work/0", state: "verified" },
  });
  expect(forged.status()).toBe(403);
  const after = await withDb(
    async (client) =>
      (await client.query("SELECT count(*)::int AS n FROM verification_annotations")).rows[0]
        ?.n as number,
  );
  expect(after).toBe(before);

  // --- Cleanup: this suite's membership must not leak into later projects.
  await withDb(async (client) => {
    await client.query("DELETE FROM org_memberships WHERE person_id = $1", [hr.id]);
  });
});

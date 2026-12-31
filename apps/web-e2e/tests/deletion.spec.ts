import { randomUUID } from "node:crypto";
import { CANDIDATE_PROFILE_VERSION } from "@matchwire/schema";
import { expect, test } from "@playwright/test";
import { scenePersonByEmail } from "../helpers/candidate-seed";
import { withDb } from "../helpers/db";
import { personByEmail, signIn, signInBoth, signInStaff } from "../helpers/session";
import { expectTypedValuesFold } from "../helpers/typed-value-fold";

test.beforeAll(async () => {
  await withDb(async (client) => {
    // Sweep the consent project's grantee org (and any failed-retry
    // leftovers). The companies that decisions-match seeded stay.
    // consent_records is append-only, so TRUNCATE is the only reset
    // (the consent.spec precedent) — this project seeds its own capture
    // rows afterwards.
    // The consent journey also seeds contact/material grant rows against
    // its grantee org — append-only, so they join the same reset.
    await client.query(
      "TRUNCATE consent_records, contact_share_records, material_consent_records CASCADE",
    );
    await client.query("DELETE FROM organizations WHERE name LIKE 'Consent Grantee %'");
    // The seat-holder journey needs to OWN the organization-global admin set; every
    // suite that asserted on memberships (org.spec) has already completed.
    await client.query("DELETE FROM org_memberships");
    // Own leftover identities from failed earlier attempts.
    await client.query("DELETE FROM persons WHERE email LIKE 'deletion-%'");
  });
});

async function countRows(sql: string, params: unknown[]): Promise<number> {
  return await withDb(async (client) => {
    const result = await client.query<{ count: string }>(sql, params);
    return Number(result.rows[0]?.count ?? Number.NaN);
  });
}

test("export journey: sign in → /profile/export downloads JSON Resume carrying the session's email", async ({
  page,
}) => {
  const suffix = randomUUID().slice(0, 8);
  const email = `deletion-export-${suffix}@example.com`;
  await signIn(page, email, "Export Candidate");
  await expect(page.locator("html")).toHaveAttribute("lang", "en");
  const person = await personByEmail(email);

  // Deliberately drift the legacy identity mirror after the session is
  // established. The self-export must use the current auth/session email,
  // never persons.email or the stored profile document.
  const stalePersonEmail = `deletion-stale-export-${suffix}@example.com`;
  await withDb(async (client) => {
    await client.query("UPDATE persons SET email = $1 WHERE id = $2", [
      stalePersonEmail,
      person.id,
    ]);
  });

  // The settings modal's data tab exposes the profile export action.
  await page.goto("/?settings=data");
  await expect(page.getByTestId("privacy-export-link")).toBeVisible();

  const response = await page.request.get("/profile/export");
  expect(response.status()).toBe(200);
  expect(response.headers()["content-type"]).toContain("application/json");
  expect(response.headers()["content-disposition"]).toBe(
    'attachment; filename="matchwire-resume.json"',
  );
  const exported: unknown = JSON.parse(await response.text());
  expect((exported as { basics?: { email?: unknown } }).basics?.email).toBe(email);
});

test("deletion journey: consequences shown → step 1 writes nothing → confirm → signed out, data gone, capture survives", async ({
  page,
}) => {
  const suffix = randomUUID().slice(0, 8);
  const email = `deletion-erase-${suffix}@example.com`;
  await signIn(page, email, "Erase Candidate");
  await expect(page.locator("html")).toHaveAttribute("lang", "en");
  const person = await scenePersonByEmail(email);
  const token = person.subjectToken;

  // Seed the erasable + surviving neighbors directly (the scouts/search
  // lesson: DB-seeding specs own their seed): a conversation with a
  // counterpart, and a capture row keyed by the person's token.
  const counterpartId = await withDb(async (client) => {
    const counterpart = await client.query<{ id: string }>(
      `INSERT INTO persons (name, resume)
       VALUES ($1, $2) RETURNING id`,
      [
        `Deletion Counterpart ${suffix}`,
        JSON.stringify({
          schemaVersion: CANDIDATE_PROFILE_VERSION,
          basics: { name: `Deletion Counterpart ${suffix}` },
        }),
      ],
    );
    const cId = counterpart.rows[0]?.id;
    if (cId === undefined) throw new Error("counterpart seed failed");
    const thread = await client.query<{ id: string }>(
      "INSERT INTO threads (organization_id) VALUES ($1) RETURNING id",
      [person.organizationId],
    );
    const threadId = thread.rows[0]?.id;
    if (threadId === undefined) throw new Error("thread seed failed");
    await client.query(
      `INSERT INTO thread_participants (organization_id, thread_id, person_id, role)
       VALUES ($1, $2, $3, 'candidate'), ($1, $2, $4, 'employer')`,
      [person.organizationId, threadId, person.id, cId],
    );
    await client.query(
      `INSERT INTO messages (organization_id, thread_id, sender_person_id, body)
       VALUES ($1, $2, $3, 'erase me later'), ($1, $2, $4, 'counterpart message')`,
      [person.organizationId, threadId, person.id, cId],
    );
    await client.query(
      `INSERT INTO consent_records
         (provenance, occurred_at, person_token, grantee_organization_id, kind, level)
       VALUES ('provided', now(), $1, $2, 'granted', 'anonymous')`,
      [token, person.organizationId],
    );
    return cId;
  });

  // Preserve old `/profile/delete` deep links with a permanent redirect into
  // the settings modal's data tab — on the candidate realm by name.
  await page.goto("/profile/delete");
  await expect(page).toHaveURL(/\/\?settings=data$/);

  // Honest consequences BEFORE the verb, alongside the export subsection.
  await expect(page.getByTestId("delete-consequences")).toBeVisible();
  await expect(page.getByTestId("delete-consequences")).toContainText("What remains");
  await expect(page.getByTestId("privacy-export-link")).toBeVisible();

  // Step 1 opens the confirmation — nothing is written yet (DB-asserted).
  await page.getByTestId("delete-start").click();
  await expect(page.locator("[data-confirm-armed]")).toBeVisible();
  // The question carries the person's name: it folds inside the tab (D-316).
  await expectTypedValuesFold(page, ["delete-question"]);
  expect(await countRows("SELECT count(*) FROM persons WHERE id = $1", [person.id])).toBe(1);

  // Step 2 confirms: session destroyed, redirected to /signin.
  await page.getByTestId("delete-confirm").click();
  await expect(page).toHaveURL(/\/signin$/);

  // The old cookie no longer authenticates.
  await page.goto("/profile");
  await expect(page).toHaveURL("/signin?returnTo=%2Fprofile");

  // Erased: the person and their authored messages. This person has no
  // chunks; `erase-person.integration.test.ts` in packages/db erases one.
  expect(await countRows("SELECT count(*) FROM persons WHERE id = $1", [person.id])).toBe(0);
  expect(
    await countRows("SELECT count(*) FROM messages WHERE sender_person_id = $1", [person.id]),
  ).toBe(0);
  // The counterpart side survives; the capture row survives unlinkably.
  expect(
    await countRows("SELECT count(*) FROM messages WHERE sender_person_id = $1", [counterpartId]),
  ).toBe(1);
  expect(
    await countRows("SELECT count(*) FROM consent_records WHERE person_token = $1", [token]),
  ).toBe(1);
  expect(await countRows("SELECT count(*) FROM persons WHERE subject_token = $1", [token])).toBe(0);
});

test("seat-holder journey: the sole admin closes the candidate account — signed out of the candidate side, person and seat intact, staff session alive", async ({
  page,
}) => {
  const suffix = randomUUID().slice(0, 8);
  const email = `deletion-admin-${suffix}@example.com`;
  // One human, both realms; the staff sign-in gave them a seat.
  await signInBoth(page, email, "Sole Admin");
  await expect(page.locator("html")).toHaveAttribute("lang", "en");
  const person = await personByEmail(email);
  const staffOrgId = await staffOrganizationIdOf(email);
  // The suite swept org_memberships in beforeAll; make this person the
  // organization's SOLE admin.
  await withDb(async (client) => {
    await client.query("DELETE FROM org_memberships");
    await client.query(
      "INSERT INTO org_memberships (organization_id, person_id, role, onboarded_at) VALUES ($1, $2, 'admin', now())",
      [staffOrgId, person.id],
    );
  });

  // Candidate wins at the candidate deep link: the candidate data tab, in
  // its CLOSE face — the enumeration says the organization account stays.
  await page.goto("/profile/delete");
  await expect(page).toHaveURL(/\/\?settings=data$/);
  await expect(page.getByTestId("delete-consequences")).toHaveAttribute("data-mode", "close");
  await expect(page.getByTestId("delete-error")).toHaveCount(0);
  await page.getByTestId("delete-start").click();
  await page.getByTestId("delete-confirm").click();
  await expect(page).toHaveURL(/\/signin$/);

  // The candidate side is gone: the cookie no longer authenticates and the
  // candidate login row is deleted; the person, the seat, and the staff
  // login all stand.
  await page.goto("/profile");
  await expect(page).toHaveURL("/signin?returnTo=%2Fprofile");
  expect(
    await countRows("SELECT count(*) FROM candidate_auth_users WHERE person_id = $1", [person.id]),
  ).toBe(0);
  expect(await countRows("SELECT count(*) FROM persons WHERE id = $1", [person.id])).toBe(1);
  expect(
    await countRows("SELECT count(*) FROM org_memberships WHERE person_id = $1", [person.id]),
  ).toBe(1);
  expect(await countRows("SELECT count(*) FROM staff_auth_users WHERE email = $1", [email])).toBe(
    1,
  );
  // The staff session in the same browser is untouched.
  await page.goto("/org/members");
  await expect(page).toHaveURL(/\/org\/members$/);
});

/** The staff session's organization — `session.organizationId`'s DB truth. */
async function staffOrganizationIdOf(email: string): Promise<string> {
  return await withDb(async (client) => {
    const result = await client.query<{ organization_id: string }>(
      "SELECT organization_id FROM staff_auth_users WHERE email = $1",
      [email],
    );
    const id = result.rows[0]?.organization_id;
    if (id === undefined) throw new Error(`no staff auth user for ${email}`);
    return id;
  });
}

test("staff self-removal journey: the seat dies into /org/signin; the person and the candidate session survive", async ({
  page,
}) => {
  const suffix = randomUUID().slice(0, 8);
  const email = `deletion-staff-${suffix}@example.com`;
  // Removing a staff membership must leave the same person's candidate account intact.
  await signInBoth(page, email, "Leaving Staff");
  await expect(page.locator("html")).toHaveAttribute("lang", "en");
  const person = await personByEmail(email);
  const staffOrgId = await staffOrganizationIdOf(email);
  // The sign-in already gave the staff their seat; this adds only
  // the helper admin, so the last-admin guard passes.
  const helperAdminId = await withDb(async (client) => {
    const helper = await client.query<{ id: string }>(
      "INSERT INTO persons (name, resume) VALUES ($1, $2) RETURNING id",
      [
        `Deletion Helper Admin ${suffix}`,
        JSON.stringify({
          schemaVersion: CANDIDATE_PROFILE_VERSION,
          basics: { name: `Deletion Helper Admin ${suffix}` },
        }),
      ],
    );
    const helperId = helper.rows[0]?.id;
    if (helperId === undefined) throw new Error("helper admin seed failed");
    await client.query(
      `INSERT INTO org_memberships (organization_id, person_id, role, onboarded_at)
       VALUES ($1, $2, 'admin', now())`,
      [staffOrgId, helperId],
    );
    return helperId;
  });

  // The root settings URL opens the candidate account when both sessions are active.
  await page.goto("/org?settings=data");
  await expect(page.getByTestId("settings-modal")).toBeVisible();
  await expect(page.getByTestId("delete-consequences")).toBeVisible();
  await expect(page.getByTestId("delete-consequences")).toContainText("What remains");
  await expect(page.getByTestId("privacy-export-link")).toHaveCount(0);
  await expect(page.getByTestId("delete-error")).toHaveCount(0);

  // Step 1 opens the confirmation — nothing is written yet (DB-asserted).
  await page.getByTestId("leave-start").click();
  await expect(page.locator("[data-confirm-armed]")).toBeVisible();
  // The question carries the person's name: it folds inside the tab (D-316).
  await expectTypedValuesFold(page, ["leave-question"]);
  expect(await countRows("SELECT count(*) FROM staff_auth_users WHERE email = $1", [email])).toBe(
    1,
  );

  // Step 2 confirms: the staff session dies and the fetcher follows the
  // redirect onto /org/signin.
  await page.getByTestId("leave-confirm").click();
  await expect(page).toHaveURL(/\/org\/signin$/);

  // The seat is gone (membership + staff auth user); the person survives.
  expect(await countRows("SELECT count(*) FROM staff_auth_users WHERE email = $1", [email])).toBe(
    0,
  );
  expect(
    await countRows("SELECT count(*) FROM org_memberships WHERE person_id = $1", [person.id]),
  ).toBe(0);
  expect(await countRows("SELECT count(*) FROM persons WHERE id = $1", [person.id])).toBe(1);

  // The candidate session in the same browser is untouched.
  await page.goto("/profile");
  await expect(page).toHaveURL(/\/profile$/);

  // Own your seed: return the admin set to what later journeys expect.
  await withDb(async (client) => {
    await client.query("DELETE FROM org_memberships WHERE person_id = $1", [helperAdminId]);
  });
});

test("staff last-admin journey: both rows render with no Banner — each press is refused in its own section, the row stays, and the seat stays intact", async ({
  page,
}) => {
  const suffix = randomUUID().slice(0, 8);
  const email = `deletion-staff-admin-${suffix}@example.com`;
  await signInStaff(page, email, "Sole Staff Admin");
  await expect(page.locator("html")).toHaveAttribute("lang", "en");
  const person = await personByEmail(email);
  const staffOrgId = await staffOrganizationIdOf(email);
  await withDb(async (client) => {
    // Own the organization-global admin set: this staff is the SOLE admin.
    await client.query("DELETE FROM org_memberships");
    await client.query(
      `INSERT INTO org_memberships (organization_id, person_id, role, onboarded_at)
       VALUES ($1, $2, 'admin', now())`,
      [staffOrgId, person.id],
    );
  });

  await page.goto("/org?settings=data");
  await expect(page.getByTestId("settings-modal")).toBeVisible();
  // The sole admin opens onto both rows and no Banner.
  await expect(page.getByTestId("leave-start")).toBeVisible();
  await expect(page.getByTestId("erase-person-start")).toBeVisible();
  await expect(page.getByTestId("delete-error")).toHaveCount(0);
  await expect(page.getByTestId("erase-blocked")).toHaveCount(0);
  await expect(page.getByTestId("delete-consequences")).toBeVisible();

  // Leaving the seat is refused in the seat section; its row stays.
  await page.getByTestId("leave-start").click();
  await page.getByTestId("leave-confirm").click();
  await expect(page.getByTestId("delete-error")).toBeVisible();
  await expect(page.getByTestId("leave-start")).toBeVisible();
  await expect(page.getByTestId("erase-blocked")).toHaveCount(0);

  // Full erasure is refused in the erasure section; its row stays.
  await page.getByTestId("erase-person-start").click();
  // The open question names the person: the name folds inside its box (D-311).
  await expectTypedValuesFold(page, ["erase-person-question"]);
  await page.getByTestId("erase-person-confirm").click();
  await expect(page.getByTestId("erase-blocked")).toBeVisible();
  await expect(page.getByTestId("erase-person-start")).toBeVisible();

  // The Banner's door leads into member management (the staff realm's own page).
  await page.getByTestId("delete-error-org-members-link").click();
  await expect(page).toHaveURL(/\/org\/members$/);

  // Nothing was written: the seat is intact.
  expect(
    await countRows("SELECT count(*) FROM org_memberships WHERE person_id = $1", [person.id]),
  ).toBe(1);
  expect(await countRows("SELECT count(*) FROM staff_auth_users WHERE email = $1", [email])).toBe(
    1,
  );
});

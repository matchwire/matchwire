import { randomUUID } from "node:crypto";
import { expect, type Page, test } from "@playwright/test";
import { CANDIDATE_PROFILE_VERSION } from "@matchwire/schema";
import { withDb } from "../helpers/db";
import { holdPosts } from "../helpers/held-posts";
import { expectHeadingOutline } from "../helpers/heading-outline";
import { holdListReads } from "../helpers/list-reads";
import { collectPageMetrics, pageOverflowPx } from "../helpers/reflow-geometry";
import {
  delayTabReads,
  expectNoPendingUnderBudget,
  installTabMoveObservers,
  readTabMoveCounts,
  resetTabMoveCounts,
  undelayTabReads,
} from "../helpers/tab-moves";
import { expectOpenedMenuFits, expectTypedValuesFold } from "../helpers/typed-value-fold";
import {
  E2E_STAFF_PASSWORD,
  personByEmail,
  seedStaffAccount,
  seedStaffInvitation,
  signIn,
  signInBoth,
  signInStaff,
  signOutViaShell,
} from "../helpers/session";

/** Page-scoped scrim counter — a true navigation would reset it to undefined. */
async function armScrimCounter(page: Page): Promise<void> {
  await page.evaluate(() => {
    (window as { __scrimCount?: number }).__scrimCount = 0;
    const observer = new MutationObserver((records) => {
      for (const record of records) {
        for (const node of record.addedNodes) {
          const hasScrim =
            node instanceof HTMLElement &&
            (node.matches('[data-testid="navigation-progress"]') ||
              node.querySelector('[data-testid="navigation-progress"]') !== null);
          if (hasScrim) {
            (window as { __scrimCount?: number }).__scrimCount =
              ((window as { __scrimCount?: number }).__scrimCount ?? 0) + 1;
          }
        }
      }
    });
    observer.observe(document.body, { childList: true, subtree: true });
  });
}

// Limit the list to this fixture so rows from other tests cannot move it onto another page.
async function gotoMembers(page: Page, suffix: string): Promise<void> {
  await page.goto(`/org/members?q=${suffix}`);
  await expect(page.getByTestId("shell-header")).toHaveAttribute("data-hydrated", "true");
}

async function seedMembership(
  organizationId: string,
  personId: string,
  role: string,
): Promise<void> {
  await withDb(async (client) => {
    await client.query(
      // Seeded staff are past first-run: stamp onboarding complete
      // so the shell gate never bounces this suite's journeys. The sign-in
      // helpers already put every staff on the roster as a `member`, so this
      // is a role UPGRADE — DO UPDATE, never a bare insert.
      `INSERT INTO org_memberships (organization_id, person_id, role, onboarded_at)
         VALUES ($1, $2, $3, now())
       ON CONFLICT (organization_id, person_id) DO UPDATE SET role = EXCLUDED.role`,
      [organizationId, personId, role],
    );
  });
}

async function membershipRole(
  organizationId: string,
  personId: string,
): Promise<string | undefined> {
  return await withDb(
    async (client) =>
      (
        await client.query<{ role: string }>(
          "SELECT role FROM org_memberships WHERE organization_id = $1 AND person_id = $2",
          [organizationId, personId],
        )
      ).rows[0]?.role,
  );
}

async function signOut(page: Page): Promise<void> {
  // Pair the signout click with the /signin URL assertion,
  // or the next sign-in silently reuses the old cookie.
  await page.goto("/profile");
  await signOutViaShell(page);
  await expect(page).toHaveURL(/\/signin$/);
}

/**
 * Admin invites `email`; the invitee reads the seat the page names, accepts
 * with a password and is signed in by the creation itself (D-214); returns
 * the person. The admin's STAFF session is dropped for the acceptance (the
 * created session must be the invitee's, not a leftover) and the invitee's
 * is dropped afterwards so the journey continues as the admin.
 */
async function inviteAndAccept(
  page: Page,
  email: string,
  name: string,
  password: string,
  adminEmail: string,
): Promise<{ id: string; organizationId: string }> {
  await page.goto("/org/members");
  // The fetcher rail needs hydration; a pre-hydration submit would navigate.
  await expect(page.getByTestId("shell-header")).toHaveAttribute("data-hydrated", "true");
  await page.getByTestId("org-invite-open").click();
  await page.getByTestId("org-invite-emails").fill(email);
  await page.getByTestId("org-invite-role").selectOption("member");
  const heldInvite = await holdPosts(page, "**/org/members.data*");
  await page.getByTestId("org-invite-submit").click();
  await expect(page.getByTestId("org-invite-submit")).toHaveAttribute("aria-busy", "true");
  await expect(page.getByTestId("org-invite-submit")).toBeDisabled();
  await expect(page.getByTestId("org-invite-emails")).toBeDisabled();
  await expect.poll(() => heldInvite.count()).toBe(1);
  await heldInvite.release();
  // Completion is ONE toast (this lane has no mailer, so "created"); a
  // successful bulk lands on the invites tab with the modal closed, and no
  // URL is drawn anywhere (D-169) — the acceptance URL below is read from
  // the row's "copy invitation URL" through the clipboard.
  await expect(
    // copy-free: the toast includes the count of one invitation.
    page.getByTestId("toast").filter({ hasText: "Created 1 invitations." }),
  ).toBeVisible();
  await expect(page).toHaveURL(/tab=invites/);
  await expect(page.getByTestId("org-invite-modal")).toHaveCount(0);
  await expect(page.getByTestId("org-members-tab-invites")).toBeFocused();
  expect(await page.locator("body").textContent()).not.toContain("/org/invite");
  expect(heldInvite.count()).toBe(1);
  const inviteUrl = await copyInvitationUrl(page, email);

  // Acceptance is a neutral page; drop the admin's staff session first so
  // the session the creation mints is the invitee's own.
  await page.request.post("/org/signout", { form: {} });
  await acceptInvitation(page, inviteUrl, { name, password, email, role: "Member" });
  const person = await personByEmail(email);
  await page.request.post("/org/signout", { form: {} });
  await signInStaff(page, adminEmail);
  return { id: person.id, organizationId: person.organizationId };
}

/**
 * The live acceptance face (D-214): the organization, role and address line
 * above the form names the seat; submitting creates the account AND signs
 * it in, and the bootstrap organization (no legal documents, no TOTP
 * requirement) walks the not-yet-onboarded member straight onto /org/ready —
 * never through /org/signin.
 */
async function acceptInvitation(
  page: Page,
  inviteUrl: string,
  seat: { name: string; password: string; email: string; role: string },
): Promise<void> {
  await page.goto(inviteUrl);
  await expectHeadingOutline(page);
  const organizationName = await withDb(async (client) => {
    const row = (
      await client.query<{ name: string }>(
        "SELECT o.name FROM organizations o JOIN org_staff_invitations i ON i.organization_id = o.id WHERE i.email = $1 ORDER BY i.created_at DESC LIMIT 1",
        [seat.email],
      )
    ).rows[0];
    if (row === undefined) throw new Error(`no invitation for ${seat.email}`);
    return row.name;
  });
  await expect(page.getByTestId("org-invite-context-org")).toHaveText(organizationName);
  await expect(page.getByTestId("org-invite-context-role")).toHaveText(seat.role);
  await expect(page.getByTestId("org-invite-context-email")).toHaveText(seat.email);
  await page.getByTestId("org-invite-name").fill(seat.name);
  await page.getByTestId("org-invite-password").fill(seat.password);
  await page.getByTestId("org-invite-submit").click();
  await expect(page).toHaveURL(/\/org\/ready$/);
  // The invited person's own user menu names the organization they just
  // joined, under their name and email (D-262); the menu is drawn on the
  // first-run vessel too.
  await page.getByTestId("shell-context-trigger").click();
  await expect(page.getByTestId("shell-identity-org")).toHaveText(organizationName);
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("shell-identity-org")).toBeHidden();
}

test("org settings journey: 403 guidance → admin invites staff, manages roles", async ({
  page,
}) => {
  test.setTimeout(240_000);
  const suffix = randomUUID().slice(0, 8);

  const adminEmail = `org-admin-${suffix}@example.com`;
  await signInBoth(page, adminEmail, "Org Admin", { roster: false });
  const admin = await personByEmail(adminEmail);
  for (const path of ["/org/profile", "/org/members"]) {
    const response = await page.goto(path);
    expect(response?.status()).toBe(403);
    await expect(page.getByTestId("org-forbidden")).toBeVisible();
    // No admin exists yet → the guidance names the bootstrap command with
    // the REAL organization id (never the placeholder).
    await expect(page.getByTestId("org-forbidden-bootstrap")).toContainText(
      `--organization ${admin.organizationId}`,
    );
    await expect(page.getByTestId("org-forbidden-bootstrap")).not.toContainText(
      // copy-free: the command must omit this literal placeholder
      "<organizations.id>",
    );
  }

  // --- Bootstrap the first admin (the grant-member seeding, done directly).
  await seedMembership(admin.organizationId, admin.id, "admin");

  // --- Organization settings is reachable from the user menu (its one
  // entrance — the org section left primary navigation); rename persists.
  await page.goto("/jobs");
  await expect(
    page.getByTestId("shell-nav").getByRole("link", { name: "Organization" }),
  ).toHaveCount(0);
  await page.getByTestId("shell-context-trigger").click();
  await page.getByTestId("shell-org-settings").click();
  await expect(page).toHaveURL(/\/org\/profile$/);
  await expect(page.getByTestId("org-rename-input")).toHaveValue(/./);
  // The fetcher rail needs hydration; a pre-hydration submit would navigate.
  await expect(page.getByTestId("shell-header")).toHaveAttribute("data-hydrated", "true");
  await armScrimCounter(page);
  const settledUrl = page.url();
  const newName = `Org ${suffix}`;
  await page.getByTestId("org-rename-input").fill(newName);
  await page.getByTestId("org-rename-submit").click();
  // The save completes on the fetcher rail: completion toast, byte-identical
  // URL, and the full-screen scrim never mounted.
  await expect(page.getByTestId("toast")).toContainText("Saved");
  await expect(page.getByTestId("org-rename-input")).toHaveValue(newName);
  expect(page.url()).toBe(settledUrl);
  expect(await page.evaluate(() => (window as { __scrimCount?: number }).__scrimCount)).toBe(0);

  // --- The stage of the name's share request saves on change, on the same
  // rail, and is the stored stage after a reload.
  const nameStage = page.getByTestId("org-request-stage-name");
  await expect(nameStage).toHaveValue("");
  await expect(page.getByTestId("org-request-stage-contact")).toHaveValue("");
  // The earlier toast leaves first, so the one read below is this save's.
  await expect(page.getByTestId("toast")).toHaveCount(0, { timeout: 15_000 });
  await nameStage.selectOption("interview_passed");
  await expect(page.getByTestId("toast")).toContainText("Saved");
  expect(page.url()).toBe(settledUrl);
  await page.reload();
  await expect(page.getByTestId("org-request-stage-name")).toHaveValue("interview_passed");
  await expect(page.getByTestId("org-request-stage-contact")).toHaveValue("");

  // --- Members: invite → accept → membership appears; roles; last-admin.
  const memberEmail = `org-member-${suffix}@example.com`;
  await gotoMembers(page, suffix);
  // copy-free: the row names the seeded admin
  await expect(page.getByTestId(`org-member-${admin.id}`)).toContainText("Org Admin");
  const member = await inviteAndAccept(
    page,
    memberEmail,
    "Org Member",
    E2E_STAFF_PASSWORD,
    adminEmail,
  );
  expect(await membershipRole(admin.organizationId, member.id)).toBe("member");
  await gotoMembers(page, suffix);
  await expect(page.getByTestId(`org-member-${member.id}`)).toContainText(memberEmail);
  const memberRow = page.getByTestId(`org-member-${member.id}`);
  const memberInitial = memberRow.getByTestId("person-chip-initial");
  // copy-free: initial of the seeded name Org Member
  await expect(memberInitial).toHaveText("O");
  await expect(memberRow.getByTestId("person-chip-image")).toHaveCount(0);
  await expect(page.getByTestId(`org-member-role-select-${member.id}`)).toHaveValue("member");
  const viewport = page.viewportSize();
  await page.setViewportSize({ width: 1024, height: 768 });
  const scrollWidthBefore = await page.evaluate(() => document.documentElement.scrollWidth);
  const roleHelpToggle = page.getByTestId("org-role-help-toggle");
  const roleHelp = page.getByTestId("org-role-help");
  await roleHelpToggle.click();
  await expect(roleHelp).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(scrollWidthBefore);
  const roleHelpBox = await roleHelp.boundingBox();
  expect(roleHelpBox).not.toBeNull();
  const roleHelpRightEdge = (roleHelpBox?.x ?? 0) + (roleHelpBox?.width ?? 0);
  expect(roleHelpRightEdge).toBeLessThanOrEqual(
    (await page.evaluate(collectPageMetrics)).offsetWidth,
  );
  await memberInitial.click();
  await expect(roleHelp).toHaveCount(0);
  await expect(roleHelpToggle).toBeFocused();
  await roleHelpToggle.click();
  await expect(roleHelp).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(roleHelp).toHaveCount(0);
  await expect(roleHelpToggle).toBeFocused();
  if (viewport !== null) await page.setViewportSize(viewport);
  await page.getByTestId("org-members-tab-invites").click();
  await expect(page.getByTestId("org-invites-empty")).toBeVisible();
  await page.getByTestId("org-members-tab-members").click();
  // Let the tab switch's URL move land BEFORE capturing the pin below.
  await expect(page).toHaveURL(/\/org\/members$/);
  // The tab switch reset the search, so our rows fell off page one again.
  await gotoMembers(page, suffix);
  // The members verbs ride the fetcher rail: arm the scrim counter after
  // hydration and pin the URL — the segment below must not navigate.
  await expect(page.getByTestId("shell-header")).toHaveAttribute("data-hydrated", "true");
  await armScrimCounter(page);
  const membersUrl = page.url();

  await page.getByTestId("org-invite-open").click();
  await expect(page.getByTestId("org-invite-modal")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("org-invite-modal")).toHaveCount(0);
  await expect(page.getByTestId("org-invite-open")).toBeFocused();
  await page.getByTestId("org-invite-open").click();
  // Opened, the recipients field takes the focus one tick after the paint (D-245).
  await expect(page.getByTestId("org-invite-emails")).toBeFocused();
  await page.getByTestId("org-invite-emails").fill(memberEmail);
  await page.getByTestId("org-invite-submit").click();
  await expect(page.getByTestId("org-invite-failures")).toContainText(memberEmail);
  await expect(page.getByTestId("org-invite-modal")).toHaveCount(0);
  // Nothing was created and no row stands pending: no landing, so the close
  // returned focus to the trigger as Radix does.
  await expect(page.getByTestId("org-invite-open")).toBeFocused();

  const memberRoleSelect = page.getByTestId(`org-member-role-select-${member.id}`);
  const memberRoleQuestion = page.getByTestId(`org-member-role-question-${member.id}`);
  await memberRoleSelect.selectOption("admin");
  // copy-free: the question names the seeded member
  await expect(memberRoleQuestion).toContainText("Org Member");
  // copy-free: the question quotes the destination role
  await expect(memberRoleQuestion).toContainText('"Admin"');
  expect(await membershipRole(admin.organizationId, member.id)).toBe("member");
  await page.getByTestId(`org-member-${member.id}`).locator("[data-confirm-cancel]").click();
  await expect(memberRoleQuestion).toHaveCount(0);
  await expect(memberRoleSelect).toHaveValue("member");
  await expect(memberRoleSelect).toBeFocused();
  expect(await membershipRole(admin.organizationId, member.id)).toBe("member");
  await memberRoleSelect.selectOption("admin");
  await expect(memberRoleQuestion).toBeVisible();
  await page.getByTestId(`org-member-role-confirm-${member.id}`).click();
  await expect(
    page.getByTestId("toast").filter({ hasText: "The role was changed." }),
  ).toBeVisible();
  await expect.poll(() => membershipRole(admin.organizationId, member.id)).toBe("admin");
  await expect(memberRoleSelect).toHaveValue("admin");
  // Two admins now: the (ex-sole) admin's row is interactive again.
  await expect(page.getByTestId(`org-member-role-select-${admin.id}`)).toBeVisible();
  await memberRoleSelect.selectOption("member");
  await expect(memberRoleQuestion).toBeVisible();
  await page.getByTestId(`org-member-role-confirm-${member.id}`).click();
  await expect.poll(() => membershipRole(admin.organizationId, member.id)).toBe("member");

  // Last-admin STRUCTURAL guard: the sole admin's row pins its
  // role as fixed text — no select, no kebab, nothing to press into an
  // error (the server's guardLastAdmin stays the final authority).
  await expect(page.getByTestId(`org-member-role-select-${admin.id}`)).toHaveCount(0);
  await expect(page.getByTestId(`org-member-menu-${admin.id}`)).toHaveCount(0);
  await expect(page.getByTestId(`org-member-role-${admin.id}`)).toHaveText("Admin");
  await expect(page.getByTestId(`org-last-admin-note-${admin.id}`)).toHaveText(
    "The only administrator",
  );
  {
    const wideViewport = page.viewportSize();
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(page.getByTestId(`org-last-admin-note-${admin.id}`)).toBeVisible();
    await expect(page.getByTestId(`org-member-role-select-${admin.id}`)).toHaveCount(0);
    await expect(page.getByTestId(`org-member-menu-${admin.id}`)).toHaveCount(0);
    await expectCellsInside(
      page.getByTestId(`org-member-${admin.id}`),
      page.getByTestId("org-members-table"),
    );
    if (wideViewport !== null) await page.setViewportSize(wideViewport);
  }
  // The whole members segment stayed on the rail: byte-identical URL, no scrim.
  expect(page.url()).toBe(membersUrl);
  expect(await page.evaluate(() => (window as { __scrimCount?: number }).__scrimCount)).toBe(0);

  // --- Remove the member (kebab, two-step in-menu confirm): the person
  // row survives, the membership is gone.
  await page.getByTestId("org-nav-members").click();
  await expect(page).toHaveURL(/\/org\/members$/);
  // Re-entering through the nav reset the search too.
  await gotoMembers(page, suffix);
  await armScrimCounter(page);
  await page.getByTestId(`org-member-menu-${member.id}`).focus();
  await page.keyboard.press("Enter");
  await expect(page.getByTestId(`org-member-remove-${member.id}`)).toBeFocused();
  await page.keyboard.press("Enter");
  // Step one only reveals the in-menu confirm — nothing happened yet.
  await expect(page.getByTestId(`org-member-remove-confirm-${member.id}`)).toBeVisible();
  await expect(page.getByTestId(`org-member-remove-cancel-${member.id}`)).toBeFocused();
  await page.keyboard.press("ArrowUp");
  await expect(page.getByTestId(`org-member-remove-confirm-${member.id}`)).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(
    page.getByTestId("toast").filter({ hasText: "The member was removed." }),
  ).toBeVisible();
  await expect(page.getByTestId(`org-member-${member.id}`)).toHaveCount(0);
  expect(await page.evaluate(() => (window as { __scrimCount?: number }).__scrimCount)).toBe(0);
  expect(await membershipRole(admin.organizationId, member.id)).toBeUndefined();
  expect((await personByEmail(memberEmail)).id).toBe(member.id);
});

test("an invited staff member's candidate sign-up lands on the SAME person; a member is not an admin", async ({
  page,
}) => {
  test.setTimeout(240_000);
  const suffix = randomUUID().slice(0, 8);

  // Admin (seeded like the grant-member bootstrap) invites by email.
  const adminEmail = `org-admin2-${suffix}@example.com`;
  await signInBoth(page, adminEmail, "Second Admin");
  const admin = await personByEmail(adminEmail);
  await seedMembership(admin.organizationId, admin.id, "admin");
  const inviteeEmail = `org-invitee-${suffix}@example.com`;
  const invitee = await inviteAndAccept(
    page,
    inviteeEmail,
    "Invited Member",
    E2E_STAFF_PASSWORD,
    adminEmail,
  );
  expect(await membershipRole(admin.organizationId, invitee.id)).toBe("member");

  // The invitee later signs up as a CANDIDATE with the same email → the
  // persons anchor is shared: one human, two realm accounts (ADR-0098).
  await signOut(page);
  await signIn(page, inviteeEmail, "Invited Member");
  const signedIn = await personByEmail(inviteeEmail);
  expect(signedIn.id).toBe(invitee.id);

  await signInStaff(page, inviteeEmail, "Invited Member");
  await page.goto("/jobs");
  await expect(page).toHaveURL(/\/org\/ready\?returnTo=%2Fjobs$/);
  await expect(page.getByTestId("org-ready-home")).toHaveText("Continue");
  await page.getByTestId("org-ready-home").click();
  await expect(page).toHaveURL(/\/jobs$/);
  await expect(page.getByTestId("shell-nav")).toBeVisible();
  await expect(page.getByTestId("shell-steps")).toHaveCount(0);
  // Without a destination the same step keeps its way home.
  await page.goto("/org/ready");
  await expect(page.getByTestId("org-ready-home")).toHaveText("Go to Home");
  await page.getByTestId("org-ready-home").click();
  await expect(page).toHaveURL("/org");
  const surfaces = [
    [
      "/org/profile",
      "Only organization admins can change the organization's name and the stages of its share requests.",
    ],
    ["/org/members", "Only organization admins can invite members and change their roles."],
    ["/org/auth", "Only organization admins can change the sign-in settings."],
  ] as const;
  for (const [path, sentence] of surfaces) {
    const response = await page.goto(path);
    expect(response?.status(), path).toBe(403);
    await expect(page, path).toHaveURL(new RegExp(`${path}$`));
    await expect(page, path).toHaveTitle("No access — matchwire");
    await expect(page.getByTestId("org-forbidden"), path).toContainText(sentence);
  }
  // This build has no module adding a tab, so the menu offers no door there.
  await page.getByTestId("shell-context-trigger").click();
  await expect(page.getByTestId("shell-settings")).toBeVisible();
  await expect(page.getByTestId("shell-org-settings")).toHaveCount(0);
  // The open menu ends inside a 320-wide screen with an unbroken 61-character
  // name, email and organization in its identity block, each folded (D-312).
  await expectOpenedMenuFits(page, ["account-menu-staff"]);
});

// All invitation-token failure variants resolve to one stable refusal string
// (auth:invitation.invalid), told on the GET itself (D-213). The page never
// discloses whether a token is unknown, expired, or already used (no
// existence oracle on an unauthenticated surface) — so every variant below
// asserts the SAME catalog string, which is itself part of the contract.
const INVITATION_INVALID_MESSAGE =
  "This invitation link is not valid. It may have expired or already been used. Ask the administrator who invited you to send a new one.";

/** Open `inviteUrl` and read the invalid face: the title, the one refusal, the sign-in link, no form. */
async function expectInvalidFace(page: Page, inviteUrl: string): Promise<void> {
  await page.goto(inviteUrl);
  await expect(page.locator("h1")).toHaveText("This invitation link is not valid");
  await expect(page.getByTestId("org-invite-invalid")).toHaveText(INVITATION_INVALID_MESSAGE);
  await expect(page.getByTestId("org-invite-to-signin")).toHaveAttribute("href", "/org/signin");
  await expect(page.getByTestId("org-invite-name")).toHaveCount(0);
  await expect(page.getByTestId("org-invite-submit")).toHaveCount(0);
  await expectHeadingOutline(page);
}

/**
 * Admin (seeded like the journeys above) issues an invitation through the
 * modal; completion is the toast and the invites-tab landing (D-169). Take
 * the URL with {@link copyInvitationUrl}.
 */
async function issueInvitation(
  page: Page,
  email: string,
  role: "member" | "evaluator" = "member",
): Promise<void> {
  await page.goto("/org/members");
  await expect(page.getByTestId("shell-header")).toHaveAttribute("data-hydrated", "true");
  await page.getByTestId("org-invite-open").click();
  await page.getByTestId("org-invite-emails").fill(email);
  await page.getByTestId("org-invite-role").selectOption(role);
  await page.getByTestId("org-invite-submit").click();
  await expect(
    // copy-free: the toast includes the count of one invitation.
    page.getByTestId("toast").filter({ hasText: "Created 1 invitations." }),
  ).toBeVisible();
  await expect(page).toHaveURL(/tab=invites/);
}

/** The page's URL carries exactly `query` as the search (`q=`) — landed. */
function narrowedTo(query: string): (url: URL) => boolean {
  return (url) => url.searchParams.get("q") === query;
}

/**
 * Narrow the invites tab to `query` and wait for the narrowing to LAND. The
 * search box moves the address 300 ms after the last keystroke, so a
 * `fill` leaves a navigation in flight; what to wait for is the URL carrying
 * `q=`, never a DOM state that already looks true before the landing — the
 * rows before the narrowing pass the same count and text assertions as the
 * rows after it, and prove nothing. React Router commits the loader data and
 * the location in one render, so a landed URL means the table is the narrowed
 * one, and a row id taken after this call stays mounted. Filling the value
 * the URL already carries fires no change and the wait is satisfied at once.
 */
async function narrowInvites(page: Page, query: string): Promise<void> {
  // The box follows the URL after a landing (D-236): a bulk's invites-tab
  // landing drops `q`, and the box is empty with it, so a fill of the word
  // just narrowed by fires a change again.
  await page.getByTestId("org-members-search").fill(query);
  await expect(page).toHaveURL(narrowedTo(query));
  // A search is a lens change, never a landing: the box keeps focus through
  // the debounced search's landing.
  await expect(page.getByTestId("org-members-search")).toBeFocused();
}

/**
 * The pending row's "copy invitation URL" (ADR-0245): narrow to the row (and
 * wait for the narrowing to land — {@link narrowInvites}), open the row's
 * menu, copy, read the clipboard back. Returns with no navigation in flight.
 * The suite grants the clipboard permissions per page (Chromium honours them
 * for the page's origin).
 */
async function copyInvitationUrl(page: Page, email: string): Promise<string> {
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
  if (!/tab=invites/.test(page.url())) {
    await page.goto("/org/members?tab=invites");
    await expect(page.getByTestId("shell-header")).toHaveAttribute("data-hydrated", "true");
  }
  await narrowInvites(page, email);
  const row = page.locator('tr[data-testid^="org-invite-"]', { hasText: email });
  await expect(row).toHaveCount(1);
  const id = ((await row.getAttribute("data-testid")) ?? "").replace("org-invite-", "");
  await page.getByTestId(`org-invite-menu-${id}`).click();
  // The copied toast cannot say this copy finished — the previous copy's
  // toast, same words, may still be up over the previous URL. Wait for this
  // row's own answer, then for the clipboard to hold what it answered.
  const answered = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      new URL(response.url()).pathname === `/org/members/invitations/${id}/url`,
  );
  await page.getByTestId(`org-invite-copy-${id}`).click();
  const answer = (await (await answered).json()) as { inviteUrl?: string };
  expect(typeof answer.inviteUrl).toBe("string");
  await expect
    .poll(() => page.evaluate(() => navigator.clipboard.readText()))
    .toBe(answer.inviteUrl);
  await expect(
    page.getByTestId("toast").filter({ hasText: "Invitation URL copied." }),
  ).toBeVisible();
  const url = await page.evaluate(() => navigator.clipboard.readText());
  // The token rides the query, never the path (D-232).
  expect(url).toContain("/org/invite?token=");
  expect(url).not.toContain("/org/invite/");
  // Nothing on the page carries the URL — the clipboard alone does.
  expect(await page.locator("body").textContent()).not.toContain("/org/invite");
  return url;
}

test("invite copy hands out the SAME URL twice, resend re-issues a NEW URL (old refuses, new accepts) and revoke deletes the row", async ({
  page,
}) => {
  test.setTimeout(240_000);
  const suffix = randomUUID().slice(0, 8);
  const adminEmail = `org-admin-resend-${suffix}@example.com`;
  await signInBoth(page, adminEmail, "Resend Admin");
  const admin = await personByEmail(adminEmail);
  await seedMembership(admin.organizationId, admin.id, "admin");

  // --- Two pending invitations with distinct prefixes and roles: the
  // resend target (member) and the revoke target (evaluator). Issuing
  // lands on the invites tab each time.
  const resendEmail = `org-resend-invitee-${suffix}@example.com`;
  await issueInvitation(page, resendEmail);
  const revokeEmail = `org-revoke-invitee-${suffix}@example.com`;
  await issueInvitation(page, revokeEmail, "evaluator");
  // --- Copy (ADR-0245): the row's menu puts the SAME URL on the clipboard
  // every time within the invitation's validity — nothing is re-issued.
  const firstUrl = await copyInvitationUrl(page, resendEmail);
  // The helper returns with its narrowing landed: no navigation is left in
  // flight to redraw the table under the next hand.
  await expect(page).toHaveURL(narrowedTo(resendEmail));
  expect(await copyInvitationUrl(page, resendEmail)).toBe(firstUrl);
  const revokedUrl = await copyInvitationUrl(page, revokeEmail);

  await page.goto(`/org/members?q=${suffix}`);
  await expect(page.getByTestId("shell-header")).toHaveAttribute("data-hydrated", "true");
  await expect(page.getByTestId("org-members-table")).toBeVisible();
  const membersTabBox = await page.getByTestId("org-members-tab-members").boundingBox();
  const membersTableBox = await page.getByTestId("org-members-table").boundingBox();
  await page.goto(`/org/members?tab=invites&q=${suffix}`);
  await expect(page.getByTestId("shell-header")).toHaveAttribute("data-hydrated", "true");
  await expect(page.getByTestId("org-invites-table")).toBeVisible();
  const invitesTabBox = await page.getByTestId("org-members-tab-members").boundingBox();
  const invitesTableBox = await page.getByTestId("org-invites-table").boundingBox();
  expect(invitesTabBox?.y).toBe(membersTabBox?.y);
  expect(invitesTableBox?.y).toBe(membersTableBox?.y);

  // --- Resend: a different verb from copying — it re-issues (new token,
  // fresh TTL), completes with one toast; the copy that
  // follows hands out the NEW URL. The row id is taken only after the
  // narrowing to that address has landed (see narrowInvites).
  await narrowInvites(page, resendEmail);
  const resendRow = page.locator('tr[data-testid^="org-invite-"]', { hasText: resendEmail });
  await expect(resendRow).toHaveCount(1);
  const resendId = ((await resendRow.getAttribute("data-testid")) ?? "").replace("org-invite-", "");
  await page.getByTestId(`org-invite-menu-${resendId}`).click();
  await page.getByTestId(`org-invite-resend-${resendId}`).click();
  await expect(
    page.getByTestId("toast").filter({ hasText: "The invitation was re-sent." }),
  ).toBeVisible();
  const secondUrl = await copyInvitationUrl(page, resendEmail);
  expect(secondUrl).not.toBe(firstUrl);

  const expiredEmail = `org-expired-row-${suffix}@example.com`;
  await withDb((client) =>
    seedStaffInvitation(client, {
      email: expiredEmail,
      role: "member",
      invitedByPersonId: admin.id,
      expired: true,
    }),
  );
  await page.goto("/org/members?tab=invites");
  await expect(page.getByTestId("shell-header")).toHaveAttribute("data-hydrated", "true");
  await narrowInvites(page, expiredEmail);
  const expiredRow = page.locator('tr[data-testid^="org-invite-"]', { hasText: expiredEmail });
  await expect(expiredRow).toHaveCount(1);
  const expiredId = ((await expiredRow.getAttribute("data-testid")) ?? "").replace(
    "org-invite-",
    "",
  );
  const expiredChip = page.getByTestId(`org-invite-expired-${expiredId}`);
  await expect(expiredChip).toHaveText("Expired");
  await page.getByTestId(`org-invite-menu-${expiredId}`).click();
  const expiredResend = page.getByTestId(`org-invite-resend-${expiredId}`);
  await expect(expiredResend).toHaveText("Re-send with a new URL");
  await expect(page.getByTestId(`org-invite-copy-${expiredId}`)).toHaveCount(0);
  await expiredResend.click();
  await expect(
    page.getByTestId("toast").filter({ hasText: "The invitation was re-sent." }),
  ).toBeVisible();
  await expect(expiredChip).toHaveCount(0);
  // The Expires column (the row's fourth cell) now holds a date.
  await expect(expiredRow.locator("td").nth(3)).toHaveText(
    /\b(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) \d{1,2}, \d{4}\b/,
  );
  const revivedUrl = await copyInvitationUrl(page, expiredEmail);

  // --- Revoke the second invitation: the row disappears with the verb toast.
  // Narrowed to the revoke address first, so the count below reads that row
  // alone and the zero after the revoke says the row itself is gone.
  await narrowInvites(page, revokeEmail);
  const revokeRow = page.locator('tr[data-testid^="org-invite-"]', { hasText: revokeEmail });
  await expect(revokeRow).toHaveCount(1);
  const revokeId = ((await revokeRow.getAttribute("data-testid")) ?? "").replace("org-invite-", "");
  await page.getByTestId(`org-invite-menu-${revokeId}`).focus();
  await page.keyboard.press("Enter");
  await page.keyboard.press("End");
  await expect(page.getByTestId(`org-invite-revoke-${revokeId}`)).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.getByTestId(`org-invite-revoke-note-${revokeId}`)).toContainText(revokeEmail);
  await expect(revokeRow).toHaveCount(1);
  await expect(page.getByTestId(`org-invite-revoke-cancel-${revokeId}`)).toBeFocused();
  await page.keyboard.press("ArrowUp");
  await expect(page.getByTestId(`org-invite-revoke-confirm-${revokeId}`)).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(
    page.getByTestId("toast").filter({ hasText: "The invitation was revoked." }),
  ).toBeVisible();
  await expect(revokeRow).toHaveCount(0);

  // --- Token outcomes: the pre-resend URL and the revoked URL both fall to
  // the ONE stable refusal; the re-issued URL accepts.
  await page.request.post("/org/signout", { form: {} });
  await expectInvalidFace(page, firstUrl);
  await expectInvalidFace(page, revokedUrl);
  // The revived invitation's copied URL opens the acceptance face for it.
  await page.goto(revivedUrl);
  await expect(page.getByTestId("org-invite-context-email")).toHaveText(expiredEmail);
  await acceptInvitation(page, secondUrl, {
    name: "Token Prober",
    password: E2E_STAFF_PASSWORD,
    email: resendEmail,
    role: "Member",
  });
});

test("re-inviting a pending address makes no second row: the band names it and lands on the invites tab; a batch with a new address shows the created toast beside the band", async ({
  page,
}) => {
  test.setTimeout(240_000);
  const suffix = randomUUID().slice(0, 8);
  const adminEmail = `org-admin-dup-${suffix}@example.com`;
  await signInBoth(page, adminEmail, "Dup Admin");
  const admin = await personByEmail(adminEmail);
  await seedMembership(admin.organizationId, admin.id, "admin");
  const pendingEmail = `org-dup-invitee-${suffix}@example.com`;
  await issueInvitation(page, pendingEmail);
  const inviteRows = page.locator('tr[data-testid^="org-invite-"]');
  const failures = page.getByTestId("org-invite-failures");

  // --- The same role again (AC5): no toast, the modal closes, the landing
  // is the invites tab, the band names the address, and the row stays one.
  await page.goto("/org/members");
  await expect(page.getByTestId("shell-header")).toHaveAttribute("data-hydrated", "true");
  await page.getByTestId("org-invite-open").click();
  await page.getByTestId("org-invite-emails").fill(pendingEmail);
  await page.getByTestId("org-invite-role").selectOption("member");
  await page.getByTestId("org-invite-submit").click();
  await expect(failures).toContainText(pendingEmail);
  await expect(failures).toContainText("This email address already has a pending invitation.");
  await expect(page.getByTestId("org-invite-modal")).toHaveCount(0);
  await expect(page).toHaveURL(/tab=invites/);
  await expect(page.getByTestId("toast")).toHaveCount(0);
  await narrowInvites(page, pendingEmail);
  await expect(inviteRows).toHaveCount(1);

  // --- A batch of a new address and the pending one (AC6): the created
  // count's toast and the band at once; two rows under this suffix.
  const newEmail = `org-dup-new-${suffix}@example.com`;
  await page.getByTestId("org-invite-open").click();
  await page.getByTestId("org-invite-emails").fill(`${newEmail}\n${pendingEmail}`);
  await page.getByTestId("org-invite-submit").click();
  const createdOneToast = page.getByTestId("toast").filter({
    // copy-free: the message includes the number of new invitations
    hasText: "Created 1 invitations.",
  });
  await expect(createdOneToast).toBeVisible();
  await expect(failures).toContainText(pendingEmail);
  await expect(page.getByTestId("org-invite-modal")).toHaveCount(0);
  // The landing dropped the narrowing from the URL, and the search box says
  // so too (D-236): the full list under an empty box, not the last word.
  await expect(page.getByTestId("org-members-search")).toHaveValue("");
  await narrowInvites(page, suffix);
  await expect(inviteRows).toHaveCount(2);

  // --- Pending under ANOTHER role (D-219, AC9/AC10): an evaluator
  // invitation re-invited as the default member. The band says which role
  // stands and offers the change; cancel and Escape close the face and hand
  // focus back; the confirm replaces the row (one row, the new role, a new
  // URL — the copied one is dead) with its own toast.
  const evaluatorEmail = `org-dup-evaluator-${suffix}@example.com`;
  await issueInvitation(page, evaluatorEmail, "evaluator");
  const oldUrl = await copyInvitationUrl(page, evaluatorEmail);
  const evaluatorRow = page.locator('tr[data-testid^="org-invite-"]', {
    hasText: evaluatorEmail,
  });
  const oldId = ((await evaluatorRow.getAttribute("data-testid")) ?? "").replace("org-invite-", "");
  await page.getByTestId("org-invite-open").click();
  await page.getByTestId("org-invite-emails").fill(evaluatorEmail);
  await page.getByTestId("org-invite-role").selectOption("member");
  await page.getByTestId("org-invite-submit").click();
  await expect(failures).toContainText(evaluatorEmail);
  // copy-free: the message includes the pending role
  await expect(failures).toContainText('Invited as "Evaluator".');
  // The row names the address a person typed: it folds inside the band (D-311).
  await expectTypedValuesFold(page, ["invite-pending-other-role"]);
  const replaceTrigger = page.getByTestId(`org-invite-replace-${oldId}`);
  // copy-free: the button includes the requested role
  await expect(replaceTrigger).toHaveText('Change to "Member" and re-invite');
  const replaceConfirm = page.getByTestId(`org-invite-replace-confirm-${oldId}`);
  const replaceNote = page.locator(`#org-invite-replace-note-${oldId}`);
  await expect(page.getByTestId("org-members-tab-invites")).toBeFocused();
  // Escape closes the face and returns focus to the trigger; nothing sent.
  await replaceTrigger.click();
  await expect(replaceNote).toContainText(evaluatorEmail);
  await expect(replaceConfirm).toHaveText("Re-invite");
  await expect(page.getByRole("dialog").getByRole("button", { name: "Cancel" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(replaceConfirm).toHaveCount(0);
  await expect(replaceTrigger).toBeFocused();
  // Cancel does the same.
  await replaceTrigger.click();
  await page.getByRole("dialog").getByRole("button", { name: "Cancel" }).click();
  await expect(replaceConfirm).toHaveCount(0);
  await expect(replaceTrigger).toBeFocused();
  await narrowInvites(page, evaluatorEmail);
  await expect(evaluatorRow).toHaveCount(1);
  await expect(evaluatorRow).toContainText("Evaluator");
  // Confirm: one toast, one row under the new role, the band gone.
  await replaceTrigger.click();
  await replaceConfirm.click();
  await expect(
    page.getByTestId("toast").filter({ hasText: "The invitation was re-issued." }),
  ).toBeVisible();
  await expect(failures).toHaveCount(0);
  await expect(evaluatorRow).toHaveCount(1);
  await expect(evaluatorRow).toContainText("Member");
  await expect(evaluatorRow).not.toHaveAttribute("data-testid", `org-invite-${oldId}`);
  const newUrl = await copyInvitationUrl(page, evaluatorEmail);
  expect(newUrl).not.toBe(oldUrl);
  await page.request.post("/org/signout", { form: {} });
  await expectInvalidFace(page, oldUrl);
});

/** Bounding box or fail — a null box means the element is not rendered. */
async function boxOf(locator: ReturnType<Page["locator"]>) {
  const box = await locator.boundingBox();
  expect(box).not.toBeNull();
  return box as NonNullable<typeof box>;
}

/** Every cell of `row` ends inside `table`'s right edge (a sub-pixel tolerance). */
async function expectCellsInside(
  row: ReturnType<Page["locator"]>,
  table: ReturnType<Page["locator"]>,
): Promise<void> {
  const tableBox = await boxOf(table);
  const tableRightEdge = tableBox.x + tableBox.width;
  const cells = row.locator("td");
  const cellCount = await cells.count();
  expect(cellCount).toBeGreaterThan(0);
  for (let index = 0; index < cellCount; index += 1) {
    const cellBox = await boxOf(cells.nth(index));
    expect(cellBox.x + cellBox.width).toBeLessThanOrEqual(tableRightEdge + 0.5);
  }
}

async function expectNoSidewaysScroll(page: Page): Promise<void> {
  expect(pageOverflowPx(await page.evaluate(collectPageMetrics))).toBeLessThanOrEqual(0);
}

/** The element's right edge is inside the visible page, short of the scrollbar's gutter. */
async function expectEndsInsideViewport(
  page: Page,
  element: ReturnType<Page["locator"]>,
): Promise<void> {
  const { offsetWidth } = await page.evaluate(collectPageMetrics);
  const box = await boxOf(element);
  expect(box.x + box.width).toBeLessThanOrEqual(offsetWidth);
}

/** A floating face (menu, popover) sits inside the visible page left to right. */
async function expectInsideViewport(page: Page, face: ReturnType<Page["locator"]>): Promise<void> {
  const { offsetWidth } = await page.evaluate(collectPageMetrics);
  const faceBox = await boxOf(face);
  expect(faceBox.x).toBeGreaterThanOrEqual(0);
  expect(faceBox.x + faceBox.width).toBeLessThanOrEqual(offsetWidth);
}

/** Cells of one row share a top edge — the row is still columns. */
async function expectRowIsColumns(row: ReturnType<Page["locator"]>): Promise<void> {
  const cells = row.locator("td");
  const first = await boxOf(cells.first());
  const cellCount = await cells.count();
  for (let index = 1; index < cellCount; index += 1) {
    const cellBox = await boxOf(cells.nth(index));
    expect(cellBox.y).toBe(first.y);
  }
}

test("the members table below 640 wide and the invites table in a box under 672px stack each row into lines inside the card; wider keeps the columns", async ({
  page,
}) => {
  test.setTimeout(240_000);
  const suffix = randomUUID().slice(0, 8);
  const adminEmail = `org-admin-narrow-${suffix}@example.com`;
  await signInBoth(page, adminEmail, "Narrow Admin");
  const admin = await personByEmail(adminEmail);
  await seedMembership(admin.organizationId, admin.id, "admin");
  // A member whose address runs past 31 characters (the reproduction's
  // width), seeded straight onto the roster; two pending invitations — one
  // at that length issued through the modal (a seeded row carries no seal,
  // so its menu has no "copy" item), one seeded whose local part is 40+
  // characters with no separator at all (nothing a browser could break on
  // but "anywhere").
  const memberEmail = `org-narrow-member-${suffix}@example.com`;
  const inviteEmail = `org-narrow-invitee-${suffix}@example.com`;
  const unbrokenInviteEmail = `orgnarrow${suffix}${"a".repeat(32)}@example.com`;
  expect(memberEmail.length).toBeGreaterThanOrEqual(31);
  expect(unbrokenInviteEmail.split("@")[0]?.length ?? 0).toBeGreaterThanOrEqual(40);
  await withDb(async (client) => {
    await seedStaffAccount(client, memberEmail, "Narrow Member");
    await seedStaffInvitation(client, {
      email: unbrokenInviteEmail,
      role: "member",
      invitedByPersonId: admin.id,
    });
  });
  await issueInvitation(page, inviteEmail, "evaluator");
  const member = await personByEmail(memberEmail);
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);

  // --- 390 wide, members tab: no sideways scroll, the "Name" head is gone,
  // "Role (?)" stands alone at the head of the list and still opens the
  // role help inside the viewport.
  await page.setViewportSize({ width: 390, height: 844 });
  await gotoMembers(page, suffix);
  const membersTable = page.getByTestId("org-members-table");
  await expect(membersTable).toBeVisible();
  await expectNoSidewaysScroll(page);
  await expect(membersTable.locator("th", { hasText: "Name" })).toBeHidden();
  const roleHead = membersTable.locator("th", { hasText: "Role" });
  await expect(roleHead).toBeVisible();
  const roleHelpToggle = page.getByTestId("org-role-help-toggle");
  await expect(roleHelpToggle).toBeVisible();
  await roleHelpToggle.click();
  const roleHelp = page.getByTestId("org-role-help");
  await expect(roleHelp).toBeVisible();
  await expect(roleHelp.locator("p")).toHaveCount(3);
  await expectInsideViewport(page, roleHelp);
  await page.keyboard.press("Escape");
  await expect(roleHelp).toHaveCount(0);

  // The member's row: two lines — the role select sits BELOW the name cell,
  // reads its current role at a width that shows the word, every cell ends
  // inside the table (the opened confirm band included), and a confirmed
  // change still completes with the verb toast.
  const memberRow = page.getByTestId(`org-member-${member.id}`);
  await expect(memberRow).toContainText(memberEmail);
  await expectCellsInside(memberRow, membersTable);
  const roleSelect = page.getByTestId(`org-member-role-select-${member.id}`);
  await expect(roleSelect).toHaveValue("member");
  const nameCellBox = await boxOf(memberRow.locator("td").first());
  const roleSelectBox = await boxOf(roleSelect);
  // The select's natural width — the word, its paddings and the border (94
  // at 390 wide for ja) — never the column's leftover.
  expect(roleSelectBox.width).toBeGreaterThanOrEqual(94);
  expect(roleSelectBox.y).toBeGreaterThanOrEqual(nameCellBox.y + nameCellBox.height);
  await expect(page.getByTestId("shell-header")).toHaveAttribute("data-hydrated", "true");
  await roleSelect.selectOption("evaluator");
  await expect(page.getByTestId(`org-member-role-question-${member.id}`)).toBeVisible();
  await expectCellsInside(memberRow, membersTable);
  await expectNoSidewaysScroll(page);
  await page.getByTestId(`org-member-role-confirm-${member.id}`).click();
  await expect(
    page.getByTestId("toast").filter({ hasText: "The role was changed." }),
  ).toBeVisible();
  await expect.poll(() => membershipRole(admin.organizationId, member.id)).toBe("evaluator");
  const memberMenu = page.getByTestId(`org-member-menu-${member.id}`);
  // The row menu opens inside the viewport and its items can be pressed.
  await memberMenu.click();
  const memberRemove = page.getByTestId(`org-member-remove-${member.id}`);
  await expect(memberRemove).toBeVisible();
  await expectInsideViewport(page, memberRemove);
  await memberRemove.click();
  await expect(page.getByTestId(`org-member-remove-confirm-${member.id}`)).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(memberRemove).toHaveCount(0);
  // The admin's row ends inside the table too. Its SOLE-admin face (fixed
  // text, no select, no menu) is not asserted here: the organization is the
  // suite-wide one, and by the time this serial project reaches this walk the
  // journeys above have left several admins on it, so no row is the last
  // admin's. The first journey asserts that face at 390 wide, right where the
  // organization provably has one admin.
  const adminRow = page.getByTestId(`org-member-${admin.id}`);
  await expectCellsInside(adminRow, membersTable);

  // --- Switching tabs never moves the tabs row or the table's top edge at
  // this width either (D-167). Arming the confirm above focused its cancel
  // button and scrolled the page by a few pixels to show it; the boxes are
  // viewport-relative, so read them from the top of the page, where the
  // fresh invites-tab load below also starts.
  await page.evaluate(() => window.scrollTo(0, 0));
  const membersTabBox = await boxOf(page.getByTestId("org-members-tab-members"));
  const membersTableBox = await boxOf(membersTable);
  await page.goto(`/org/members?tab=invites&q=${suffix}`);
  await expect(page.getByTestId("shell-header")).toHaveAttribute("data-hydrated", "true");
  const invitesTable = page.getByTestId("org-invites-table");
  await expect(invitesTable).toBeVisible();
  expect((await boxOf(page.getByTestId("org-members-tab-members"))).y).toBe(membersTabBox.y);
  expect((await boxOf(invitesTable)).y).toBe(membersTableBox.y);

  // --- 390 wide, invites tab: no sideways scroll even with the unbroken
  // address, no header row, "Invited on" spoken by the row itself, the menu
  // opens inside the viewport and copies.
  await expectNoSidewaysScroll(page);
  await expect(invitesTable.locator("thead")).toBeHidden();
  const inviteRows = page.locator('tr[data-testid^="org-invite-"]');
  await expect(inviteRows).toHaveCount(2);
  const unbrokenRow = inviteRows.filter({ hasText: unbrokenInviteEmail });
  await expectCellsInside(unbrokenRow, invitesTable);
  const inviteRow = inviteRows.filter({ hasText: inviteEmail });
  await expectCellsInside(inviteRow, invitesTable);
  const inviteId = ((await inviteRow.getAttribute("data-testid")) ?? "").replace("org-invite-", "");
  const invitedAtLabel = page.getByTestId(`org-invite-invited-at-label-${inviteId}`);
  await expect(invitedAtLabel).toBeVisible();
  await expect(invitedAtLabel).toContainText("Invited on");
  await expect(inviteRow).toContainText("Evaluator");
  const inviteEmailCellBox = await boxOf(inviteRow.locator("td").first());
  const invitedAtCellBox = await boxOf(inviteRow.locator("td").nth(2));
  expect(invitedAtCellBox.y).toBeGreaterThanOrEqual(
    inviteEmailCellBox.y + inviteEmailCellBox.height,
  );
  // The expiry continues the fact line on the next line (D-257): its own
  // word before the date, at the Invited on's left edge, right under it.
  const expiresAtLabel = page.getByTestId(`org-invite-expires-at-label-${inviteId}`);
  await expect(expiresAtLabel).toBeVisible();
  await expect(expiresAtLabel).toContainText("Expires");
  const expiresAtCellBox = await boxOf(inviteRow.locator("td").nth(3));
  expect(expiresAtCellBox.x).toBe(invitedAtCellBox.x);
  expect(expiresAtCellBox.y).toBeGreaterThanOrEqual(invitedAtCellBox.y + invitedAtCellBox.height);
  await page.getByTestId(`org-invite-menu-${inviteId}`).click();
  const inviteCopy = page.getByTestId(`org-invite-copy-${inviteId}`);
  await expect(inviteCopy).toBeVisible();
  await expectInsideViewport(page, inviteCopy);
  await inviteCopy.click();
  await expect(
    page.getByTestId("toast").filter({ hasText: "Invitation URL copied." }),
  ).toBeVisible();
  await page.getByTestId(`org-invite-menu-${inviteId}`).click();
  await page.getByTestId(`org-invite-revoke-${inviteId}`).click();
  const inviteRevokeNote = page.getByTestId(`org-invite-revoke-note-${inviteId}`);
  await expect(inviteRevokeNote).toContainText(inviteEmail);
  // The face is wider than the item list it replaces, and the popper
  // re-anchors its right edge a frame later: read the boxes once they settle.
  await expect(async () => {
    await expectInsideViewport(page, inviteRevokeNote);
    await expectInsideViewport(page, page.getByTestId(`org-invite-revoke-confirm-${inviteId}`));
  }).toPass();
  // At 320 the note's own cap is wider than the screen: the menu's is not.
  await expectOpenedMenuFits(page, ["invite-revoke-menu"]);
  await page.keyboard.press("Escape");
  await expect(page.getByTestId(`org-invite-revoke-confirm-${inviteId}`)).toHaveCount(0);
  await expect(inviteRows).toHaveCount(2);

  // --- 320 wide (the floor): the tables end inside the viewport and every
  // cell inside its table. The DOCUMENT is not asserted here — the app
  // shell's header runs to 358 at this width on every page, which is the
  // shell's own phenomenon (filed apart), not the tables'.
  await page.setViewportSize({ width: 320, height: 568 });
  await page.goto(`/org/members?tab=invites&q=${suffix}`);
  await expect(page.getByTestId("shell-header")).toHaveAttribute("data-hydrated", "true");
  await expect(invitesTable).toBeVisible();
  await expectEndsInsideViewport(page, invitesTable);
  await expectCellsInside(unbrokenRow, invitesTable);
  await gotoMembers(page, suffix);
  await expect(membersTable).toBeVisible();
  await expectEndsInsideViewport(page, membersTable);
  await expectCellsInside(memberRow, membersTable);

  // --- 640 and 1280 wide: the members table's column heads are back and a
  // row is one line. The invitations table answers to its own box:
  // at 640 the box is under 672px and it is still the stack; at 1280 the
  // heads are back, and the cell no longer says "Invited on" — the head does.
  for (const width of [640, 1280]) {
    await page.setViewportSize({ width, height: 900 });
    await gotoMembers(page, suffix);
    await expect(membersTable).toBeVisible();
    await expect(membersTable.locator("th", { hasText: "Name" })).toBeVisible();
    await expect(roleHead).toBeVisible();
    await expectRowIsColumns(memberRow);
    await page.goto(`/org/members?tab=invites&q=${suffix}`);
    await expect(page.getByTestId("shell-header")).toHaveAttribute("data-hydrated", "true");
    await expect(invitesTable).toBeVisible();
    if (width === 640) {
      await expect(invitesTable.locator("thead")).toBeHidden();
      await expect(invitedAtLabel).toBeVisible();
      await expect(expiresAtLabel).toBeVisible();
      await expectCellsInside(inviteRow, invitesTable);
      continue;
    }
    for (const head of ["Email", "Role", "Invited on", "Expires"]) {
      await expect(invitesTable.locator("th", { hasText: head })).toBeVisible();
    }
    await expectRowIsColumns(inviteRow);
    await expect(invitedAtLabel).toBeHidden();
    await expect(expiresAtLabel).toBeHidden();
  }
});

/**
 * Twenty-one members and twenty-one pending invitations in the admin's
 * organization (the tab pages twenty at a time, ORG_MEMBERS_PAGE_SIZE), so
 * both tabs carry a second page — the scene the tabs' and the pagers' in-page
 * moves are judged in. Persons and rows go in directly, the roster's shape.
 */
async function seedTwoPagesOfStaff(
  organizationId: string,
  inviterPersonId: string,
  suffix: string,
  count: number,
): Promise<void> {
  await withDb(async (client) => {
    await client.query(
      `WITH people AS (
         INSERT INTO persons (name, email, resume)
         SELECT 'Roster ' || lpad(s.n::text, 2, '0'),
                'lens-member-' || $2 || '-' || s.n || '@example.com',
                jsonb_build_object('schemaVersion', $4::text, 'basics', jsonb_build_object('name', 'Roster ' || lpad(s.n::text, 2, '0')))
           FROM generate_series(1, $3::int) AS s(n)
         RETURNING id
       )
       INSERT INTO org_memberships (organization_id, person_id, role, onboarded_at)
       SELECT $1, id, 'member', now() FROM people`,
      [organizationId, suffix, count, CANDIDATE_PROFILE_VERSION],
    );
    await client.query(
      `INSERT INTO org_staff_invitations (organization_id, email, role, token_hash, invited_by_person_id, expires_at)
       SELECT $1, 'lens-invite-' || $2 || '-' || s.n || '@example.com', 'member',
              encode(sha256(('lens-' || $2 || '-' || s.n)::bytea), 'hex'), $3, now() + interval '7 days'
         FROM generate_series(1, $4::int) AS s(n)`,
      [organizationId, suffix, inviterPersonId, count],
    );
  });
}

/** The members lens's pager number link, read from the one pager the lens draws. */
function membersPageLink(page: Page, label: string) {
  return page
    .getByTestId("members-lens")
    .getByRole("navigation")
    .getByRole("link", { name: label, exact: true });
}

test("Members and Invited tabs, pagers and search stay interactive while their reads are slow", async ({
  page,
}) => {
  test.setTimeout(240_000);
  const suffix = randomUUID().slice(0, 8);
  const adminEmail = `lens-admin-${suffix}@example.com`;
  await signInBoth(page, adminEmail, "Lens Admin");
  const admin = await personByEmail(adminEmail);
  await seedMembership(admin.organizationId, admin.id, "admin");
  await seedTwoPagesOfStaff(admin.organizationId, admin.id, suffix, 21);

  await page.goto("/org/members");
  await expect(page.getByTestId("shell-header")).toHaveAttribute("data-hydrated", "true");
  const lens = page.getByTestId("members-lens");
  await expect(lens).toHaveAttribute("aria-busy", "false");
  await expect(page.getByTestId("org-members-tab-members")).toHaveAttribute("aria-current", "page");
  await expect(membersPageLink(page, "2")).toBeVisible();
  // The triggers whose `disabled` and `aria-current` are watched are the
  // tabs (one selector: the observer appends `[disabled]` to it); the pagers'
  // numbers are anchors and cannot be disabled.
  await installTabMoveObservers(page, {
    busyTestId: "members-lens",
    triggerSelector: '[data-testid^="org-members-tab-"]',
  });
  await delayTabReads(page);

  // Tabs: the pressed tab's underline moves before the read returns.
  await page.getByTestId("org-members-tab-invites").click();
  await expect(page.getByTestId("org-members-tab-invites")).toHaveAttribute("aria-current", "page");
  await expect(page).toHaveURL(/\/org\/members\?tab=invites$/);
  await expect(lens).toHaveAttribute("aria-busy", "false");
  await expect(page.getByTestId("org-invites-table")).toBeVisible();
  await page.getByTestId("org-members-tab-members").click();
  await expect(page.getByTestId("org-members-tab-members")).toHaveAttribute("aria-current", "page");
  await expect(page).toHaveURL(/\/org\/members$/);
  await expect(lens).toHaveAttribute("aria-busy", "false");
  await expect(page.getByTestId("org-members-table")).toBeVisible();
  // The members pager.
  await membersPageLink(page, "2").click();
  await expect(page).toHaveURL(/\/org\/members\?page=2$/);
  await expect(membersPageLink(page, "2")).toHaveAttribute("aria-current", "page");
  await expect(lens).toHaveAttribute("aria-busy", "false");
  await membersPageLink(page, "1").click();
  await expect(page).toHaveURL(/\/org\/members$/);
  await expect(lens).toHaveAttribute("aria-busy", "false");
  // The invites pager.
  await page.getByTestId("org-members-tab-invites").click();
  await expect(page).toHaveURL(/\/org\/members\?tab=invites$/);
  await expect(lens).toHaveAttribute("aria-busy", "false");
  await membersPageLink(page, "2").click();
  await expect(page).toHaveURL(/\/org\/members\?tab=invites&page=2$/);
  await expect(membersPageLink(page, "2")).toHaveAttribute("aria-current", "page");
  await expect(lens).toHaveAttribute("aria-busy", "false");
  await expect(page.getByTestId("org-invites-table")).toBeVisible();

  const delayed = await readTabMoveCounts(page);
  expect(delayed).toBeDefined();
  expect(delayed?.scrims).toBe(0);
  expect(delayed?.busy).toBeGreaterThanOrEqual(6);
  expect(delayed?.pending).toBeGreaterThanOrEqual(1);
  expect(delayed?.disabledWhileBusy).toBe(0);
  expect(delayed?.underlineFirst).toBeGreaterThanOrEqual(2);
  await expect(page.getByTestId("tab-pending")).toHaveCount(0);
  await expect(page.locator('[data-testid^="org-members-tab-"][disabled]')).toHaveCount(0);

  // The control round: the same moves with no delay show neither the scrim
  // nor the pending face.
  await undelayTabReads(page);
  await resetTabMoveCounts(page);
  await page.getByTestId("org-members-tab-members").click();
  await expect(page).toHaveURL(/\/org\/members$/);
  await expect(lens).toHaveAttribute("aria-busy", "false");
  await membersPageLink(page, "2").click();
  await expect(page).toHaveURL(/\/org\/members\?page=2$/);
  await expect(lens).toHaveAttribute("aria-busy", "false");
  const undelayed = await readTabMoveCounts(page);
  expect(undelayed).toBeDefined();
  expect(undelayed?.scrims).toBe(0);
  expectNoPendingUnderBudget(undelayed);
  expect(undelayed?.disabledWhileBusy).toBe(0);

  // The tool row's search waits in the list as well (D-478). A person types
  // part of a word, pauses until the list says that it is loading, and types
  // the rest: every letter stays, and so does the focus. The read is held
  // rather than delayed, so the letters after the pause always meet the wait.
  const searchReads = await holdListReads(page, "/org/members");
  const search = page.getByTestId("org-members-search");
  await search.click();
  await page.keyboard.type(suffix.slice(0, 4));
  await expect(lens).toHaveAttribute("aria-busy", "true");
  await expect(page.getByTestId("tab-pending")).toHaveCount(1);
  await page.keyboard.type(suffix.slice(4));
  await expect(search).toHaveValue(suffix);
  searchReads.release();
  await expect(page).toHaveURL(narrowedTo(suffix));
  await expect(lens).toHaveAttribute("aria-busy", "false");
  await expect(search).toHaveValue(suffix);
  await expect(search).toBeFocused();
  expect(await searchReads.scrims()).toBe(0);
});

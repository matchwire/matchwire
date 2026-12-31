import { randomUUID } from "node:crypto";
import { hashOAuthToken } from "@matchwire/db";
import { expect, type Page, test } from "@playwright/test";
import { scenePersonByEmail, seedDelegationConsumption } from "../helpers/candidate-seed";
import { expectStripBelowRowText, rowGeometry } from "../helpers/confirm-strip";
import { withDb } from "../helpers/db";
import { E2E_PASSWORD, signIn } from "../helpers/session";
import { dragFromCardToMargin, pressCardSurface, pressWideMargin } from "../helpers/wide-dialog";
import { isolateRateLimitBucket } from "../helpers/rate-limit";

// Each scenario signs in from an address of its own (helpers/rate-limit.ts).
test.beforeEach(async ({ page }) => {
  await isolateRateLimitBucket(page);
});

/**
 * Covers the settings modal (`?settings=<tab>`) and the re-homed standalone
 * pages: the avatar-menu door, the seven-tab walk with URL-driven state, the
 * Escape close with focus return, the mobile full-screen face, permanent
 * redirects from the retired hub URLs, and the signed-out deep link's
 * returnTo restoration.
 */

const TABS = [
  "account",
  "notifications",
  "connections",
  "ai",
  "coordinator",
  "security",
  "data",
] as const;

/**
 * The visible body probe per tab, once its fetcher read lands. The
 * connections tab has NO probe: the e2e lane pins the
 * calendar env dark, so the calendar-only tab is honestly empty — the walk
 * asserts absence instead (the staff-auth posture).
 */
const TAB_PROBE: Record<Exclude<(typeof TABS)[number], "connections">, string> = {
  // The identity row anchors the account tab even with storage off.
  account: "account-email",
  notifications: "notifications-table",
  // The lane pins MW_PUBLIC_BACKEND_URL empty, so the connect guide's honest
  // pending URL is always there; the ledger is on the coordinator tab.
  ai: "mcp-url-pending",
  coordinator: "delegation-ledger",
  security: "security-password-current",
  data: "privacy-export-link",
};

test("Open settings from the avatar menu, visit all seven tabs and close with Escape", async ({
  page,
}) => {
  test.setTimeout(120_000);
  const suffix = randomUUID().slice(0, 8);
  await signIn(page, `settings-modal-${suffix}@example.com`, "Settings Modal");

  await page.goto("/profile");
  await expect(page.getByTestId("shell-header")).toHaveAttribute("data-hydrated", "true");
  // The avatar menu's Settings row is the one door; it pushes the reserved
  // parameter over the CURRENT pathname, landing on the default account tab.
  await page.getByTestId("shell-context-trigger").click();
  await page.getByTestId("shell-settings").click();
  await expect(page).toHaveURL(/\/profile\?settings=account$/);
  const modal = page.getByTestId("settings-modal");
  await expect(modal).toBeVisible();
  await expect(page.getByTestId(TAB_PROBE.account)).toBeVisible();

  // Walk all seven tabs; the parameter follows and each body mounts lazily.
  for (const tab of TABS) {
    await page.getByTestId(`settings-tab-${tab}`).click();
    await expect(page).toHaveURL(new RegExp(`/profile\\?settings=${tab}$`));
    if (tab === "connections") {
      // Calendar-only, and the lane pins its env dark: the tab
      // is honestly empty — no skeleton pretending data is coming, no group.
      await expect(page.getByTestId("settings-skeleton-connections")).toHaveCount(0);
      await expect(page.getByTestId("connections-calendar-group")).toHaveCount(0);
    } else {
      await expect(page.getByTestId(TAB_PROBE[tab])).toBeVisible();
    }
    if (tab === "ai") {
      // The lane leaves MW_PUBLIC_BACKEND_URL empty. A fresh account has no keys to list.
      await expect(page.getByTestId("mcp-url-pending")).toBeVisible();
      await expect(page.getByTestId("ai-connections-table")).toHaveCount(0);
    }
    if (tab === "coordinator") {
      // The ledger's one item is there from day one, above the drafting
      // sections in the same panel.
      const panel = page.getByTestId("settings-tab-panel-coordinator");
      await expect(panel.getByTestId("ledger-item-slots")).toBeVisible();
      await expect(panel.getByTestId("drafting-match")).toBeVisible();
      const ledgerBox = await panel.getByTestId("delegation-ledger").boundingBox();
      const draftingBox = await panel.getByTestId("drafting-settings").boundingBox();
      expect(ledgerBox?.y).toBeLessThan(draftingBox?.y ?? Number.NEGATIVE_INFINITY);
    }
  }

  // Escape strips only the parameter and hands focus back to the menu pill.
  await page.keyboard.press("Escape");
  await expect(modal).not.toBeVisible();
  await expect(page).toHaveURL(/\/profile$/);
  await expect(page.getByTestId("shell-context-trigger")).toBeFocused();
});

// One Escape can produce another keydown after composition ends.
async function sendRealImeEscape(page: Page, shape: "chrome" | "safari"): Promise<void> {
  await page.evaluate((order) => {
    const field = document.activeElement ?? document.body;
    const stamp = <E extends Event>(event: E, at: number): E => {
      Object.defineProperty(event, "timeStamp", { value: at });
      return event;
    };
    const key = (type: string, keyCode: number, isComposing: boolean, at: number) =>
      stamp(
        new KeyboardEvent(type, {
          key: "Escape",
          keyCode,
          isComposing,
          bubbles: true,
          cancelable: true,
        }),
        at,
      );
    const pressedAt = performance.now();
    if (order === "chrome") field.dispatchEvent(key("keydown", 229, true, pressedAt));
    field.dispatchEvent(
      stamp(new CompositionEvent("compositionend", { bubbles: true, data: "" }), pressedAt + 2),
    );
    if (order === "chrome") field.dispatchEvent(key("keyup", 27, false, pressedAt));
    field.dispatchEvent(key("keydown", 27, false, pressedAt));
  }, shape);
}

test("Escape that cancels Japanese composition keeps settings open until the next Escape", async ({
  page,
}) => {
  const suffix = randomUUID().slice(0, 8);
  await signIn(page, `ime-escape-${suffix}@example.com`, "IME Escape Candidate");
  await page.goto("/profile?settings=coordinator");
  await expect(page.getByTestId("shell-header")).toHaveAttribute("data-hydrated", "true");
  const modal = page.getByTestId("settings-modal");
  const match = page.getByTestId("drafting-match");
  await match.fill("てすと"); // copy-free: Japanese input models composition cancellation in Chrome and Safari.
  await match.focus();

  for (const shape of ["chrome", "safari"] as const) {
    await sendRealImeEscape(page, shape);
    // Past the same-press window, so a close would have happened by now.
    await page.waitForTimeout(300);
    await expect(modal).toBeVisible();
    await expect(match).toHaveValue("てすと"); // copy-free: Japanese input models composition cancellation in Chrome and Safari.
    await expect(match).toBeFocused();
  }

  // The next, uncomposed Escape closes the modal as it always has.
  await page.keyboard.press("Escape");
  await expect(modal).not.toBeVisible();
  await expect(page).toHaveURL(/\/profile$/);
});

test("Clicking outside settings restores focus and discards drafts without confirming pending actions", async ({
  page,
}) => {
  test.setTimeout(120_000);
  const suffix = randomUUID().slice(0, 8);
  await signIn(page, `settings-margin-${suffix}@example.com`, "Settings Margin");
  const modal = page.getByTestId("settings-modal");
  const menu = page.getByTestId("shell-context-trigger");
  const reopen = async (tab: (typeof TABS)[number]) => {
    await menu.click();
    await page.getByTestId("shell-settings").click();
    await expect(modal).toBeVisible();
    await page.getByTestId(`settings-tab-${tab}`).click();
  };

  // A press on the card's own surface, or one that began there, is inside.
  await page.goto("/profile?kept=1&settings=account");
  await expect(page.getByTestId("shell-header")).toHaveAttribute("data-hydrated", "true");
  await expect(page.getByTestId(TAB_PROBE.account)).toBeVisible();
  for (const spot of ["header", "panel"] as const) {
    await pressCardSurface(page, modal, spot);
    await expect(modal).toBeVisible();
  }
  await dragFromCardToMargin(page, modal);
  await expect(modal).toBeVisible();

  // The margin closes: only the reserved parameter leaves the URL, by
  // replace, and focus goes back to the avatar menu.
  await pressWideMargin(page, modal);
  await expect(modal).toHaveCount(0);
  await expect(page).toHaveURL(/\/profile\?kept=1$/);
  await expect(menu).toBeFocused();

  // An armed inline confirm: the margin closes the whole modal and the
  // confirmed operation is never sent; reopened, the confirm is at rest.
  await reopen("data");
  const posts: string[] = [];
  page.on("request", (request) => {
    if (request.method() !== "GET") posts.push(`${request.method()} ${request.url()}`);
  });
  await page.getByTestId("delete-start").click();
  const dataPanel = page.getByTestId("settings-tab-panel-data");
  await expect(dataPanel.locator("[data-confirm-armed]")).toHaveCount(1);
  await expect(page.getByTestId("delete-confirm")).toBeVisible();
  await pressWideMargin(page, modal, "top");
  await expect(modal).toHaveCount(0);
  await expect(menu).toBeFocused();
  await reopen("data");
  await expect(page.getByTestId("delete-start")).toBeVisible();
  await expect(dataPanel.locator("[data-confirm-armed]")).toHaveCount(0);
  expect(posts).toEqual([]);

  // Unsaved text goes with the close, unasked — the way Escape and
  // the Close button already drop it; reopened, the saved value is back.
  await page.getByTestId("settings-tab-coordinator").click();
  const match = page.getByTestId("drafting-match");
  await expect(match).toBeVisible();
  const saved = await match.inputValue();
  await match.fill("Unsaved draft."); // copy-free: Unsaved instructions typed by the candidate.
  await pressWideMargin(page, modal);
  await expect(modal).toHaveCount(0);
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await reopen("coordinator");
  await expect(page.getByTestId("drafting-match")).toHaveValue(saved);
  expect(posts).toEqual([]);
});

test("Settings opens full screen at 375px and supports the same tab navigation", async ({
  page,
}) => {
  test.setTimeout(120_000);
  const suffix = randomUUID().slice(0, 8);
  await signIn(page, `settings-mobile-${suffix}@example.com`, "Settings Mobile");
  await page.setViewportSize({ width: 375, height: 812 });

  await page.goto("/profile?settings=notifications");
  const modal = page.getByTestId("settings-modal");
  await expect(modal).toBeVisible();
  await expect(page.getByTestId(TAB_PROBE.notifications)).toBeVisible();
  // Below `sm` the card is the whole viewport (no centered chrome).
  const card = modal.locator("> div");
  const box = await card.boundingBox();
  expect(box?.width).toBe(375);
  expect(box?.height).toBe(812);

  for (const tab of ["notifications", "security"] as const) {
    await page.getByTestId(`settings-tab-${tab}`).click();
    await expect(page.getByTestId(TAB_PROBE[tab])).toBeVisible();
  }
  await page.keyboard.press("Escape");
  await expect(modal).not.toBeVisible();
});

test("Legacy settings URLs redirect permanently to the modal or the relocated page", async ({
  page,
}) => {
  const suffix = randomUUID().slice(0, 8);
  await signIn(page, `settings-redirect-${suffix}@example.com`, "Settings Redirect");

  // The hub lands on candidate home (named by realm) with the modal open on
  // the account tab.
  await page.goto("/settings");
  await expect(page).toHaveURL(/\/\?settings=account$/);
  await expect(page.getByTestId("settings-modal")).toBeVisible();
  await expect(page.getByTestId(TAB_PROBE.account)).toBeVisible();
  await expect(page.getByTestId("home-candidate")).toBeVisible();

  // A retired panel URL lands on its re-homed page.
  await page.goto("/settings/conditions");
  await expect(page).toHaveURL(/\/conditions$/);
  await expect(page.getByTestId("conditions-panel")).toBeVisible();

  // The account-panel URL lands in the modal's matching tab.
  await page.goto("/settings/notifications");
  await expect(page).toHaveURL(/\/\?settings=notifications$/);
  await expect(page.getByTestId(TAB_PROBE.notifications)).toBeVisible();
});

test("Signing in restores the settings deep link", async ({ page }) => {
  test.setTimeout(120_000);
  // A signed-out modal deep link on the bare root round-trips through
  // sign-in and reopens the same tab.
  const suffix = randomUUID().slice(0, 8);
  const email = `settings-return-${suffix}@example.com`;
  await signIn(page, email, "Settings Return");
  await page.getByTestId("shell-context-trigger").click();
  await page.getByTestId("shell-signout").click();
  await expect(page).toHaveURL(/\/signin$/);

  await page.goto("/?settings=notifications");
  await expect(page).toHaveURL("/signin?returnTo=%2F%3Fsettings%3Dnotifications");
  await page.getByTestId("signin-email").fill(email);
  await page.getByTestId("signin-password").fill(E2E_PASSWORD);
  await page.getByTestId("signin-submit").click();
  await expect(page).toHaveURL(/\/\?settings=notifications$/);
  await expect(page.getByTestId(TAB_PROBE.notifications)).toBeVisible();
});
test("Automatic interview replies persist through changes in intent and revoking a connected AI", async ({
  page,
}) => {
  test.setTimeout(180_000);
  const suffix = randomUUID().slice(0, 8);
  const email = `ledger-${suffix}@example.com`;
  await signIn(page, email, "Ledger Candidate");
  const candidate = await scenePersonByEmail(email);

  // One connected AI, seeded the consent-flow way (auth tables carry no
  // domain choke; the shape mirrors api-settings-ai.integration.test.ts).
  const clientId = `ledger-client-${suffix}`;
  const shortClientId = `ledger-short-${suffix}`;
  await withDb(async (client) => {
    const user = (
      await client.query<{ id: string }>(
        "SELECT id FROM candidate_auth_users WHERE person_id = $1",
        [candidate.id],
      )
    ).rows[0];
    if (user === undefined) throw new Error("auth user missing");
    await client.query(
      `INSERT INTO candidate_auth_oauth_clients (name, client_id, redirect_uris)
       VALUES ('Ledger Test Client', $1, ARRAY['https://client.example/cb'])`,
      [clientId],
    );
    // The token is stored hashed, the way the plugin stores one.
    await client.query(
      `INSERT INTO candidate_auth_oauth_access_tokens (token, expires_at, client_id, user_id, scopes)
       VALUES ($1, now() + interval '1 hour', $2, $3, ARRAY['profile:read'])`,
      [hashOAuthToken(`at-${suffix}`), clientId, user.id],
    );
    await client.query(
      `INSERT INTO candidate_auth_oauth_consents (client_id, user_id, scopes)
       VALUES ($1, $2, ARRAY['profile:read'])`,
      [clientId, user.id],
    );
    // A second connection under a SHORT name: its confirm strip is narrow
    // enough to fit beside the text, which is the case the row's layout has
    // to decide.
    await client.query(
      `INSERT INTO candidate_auth_oauth_clients (name, client_id, redirect_uris)
       VALUES ('Claude', $1, ARRAY['https://client.example/cb'])`,
      [shortClientId],
    );
    await client.query(
      `INSERT INTO candidate_auth_oauth_access_tokens (token, expires_at, client_id, user_id, scopes)
       VALUES ($1, now() + interval '1 hour', $2, $3, ARRAY['profile:read'])`,
      [hashOAuthToken(`at-short-${suffix}`), shortClientId, user.id],
    );
    await client.query(
      `INSERT INTO candidate_auth_oauth_consents (client_id, user_id, scopes)
       VALUES ($1, $2, ARRAY['profile:read'])`,
      [shortClientId, user.id],
    );
    // Two delivery endpoints: one that the first connection registered,
    // written the way `create_person_webhook_endpoint` records its caller's
    // client, and one with no recorded app.
    await client.query(
      `INSERT INTO person_webhook_endpoints (person_id, url, secret, registered_client_id)
       VALUES ($1, $2, $3, $4), ($1, $5, $6, NULL)`,
      [
        candidate.id,
        `https://hooks.example.com/${suffix}`,
        `mw_whsec_${suffix}`,
        clientId,
        `https://hooks.example.com/unrecorded-${suffix}`,
        `mw_whsec_unrecorded-${suffix}`,
      ],
    );
  });
  const endpointIds = await withDb(async (client) => {
    const rows = (
      await client.query<{ id: string; registered_client_id: string | null }>(
        "SELECT id, registered_client_id FROM person_webhook_endpoints WHERE person_id = $1",
        [candidate.id],
      )
    ).rows;
    const byApp = rows.find((row) => row.registered_client_id === clientId)?.id;
    const unrecorded = rows.find((row) => row.registered_client_id === null)?.id;
    if (byApp === undefined || unrecorded === undefined) throw new Error("endpoints missing");
    return { byApp, unrecorded };
  });
  // Grant through the real choke pair so the item starts on (the seed grants
  // and consumes one slot exactly the way the coordinator does; the consumed
  // row is attribution only — the settings show no per-slot history).
  await seedDelegationConsumption({ candidate });

  // The ledger's home is the AI coordinator tab; the connected
  // AI's row stays on the AI tab, read further down after a tab switch.
  await page.goto("/profile?settings=coordinator");
  const ledger = page.getByTestId("delegation-ledger");
  await expect(ledger).toBeVisible();

  // The slots item.
  const item = page.getByTestId("ledger-item-slots");
  await expect(item).toBeVisible();
  const toggle = page.getByTestId("ledger-toggle-slots");
  // The seed granted slots through the choke — the switch reads the server's state.
  await expect(toggle).toHaveAttribute("aria-checked", "true");
  await expect(page.getByTestId("ledger-state-slots")).toHaveText("Automatic");

  // AC2: a toggle persists through the choke and survives a reload.
  await toggle.click();
  await expect(page.getByTestId("toast").first()).toContainText("Saved.");
  await expect(toggle).toHaveAttribute("aria-checked", "false");
  await expect(page.getByTestId("ledger-state-slots")).toHaveText("You answer");
  await page.reload();
  await expect(page.getByTestId("ledger-toggle-slots")).toHaveAttribute("aria-checked", "false");

  // The AI tab explains each connection before the two-step revoke.
  await page.getByTestId("settings-tab-ai").click();
  await expect(page).toHaveURL(/\/profile\?settings=ai$/);
  const clientRow = page.getByTestId(`oauth-connection-row-${clientId}`);
  await expect(clientRow).toBeVisible();
  await expect(clientRow).toContainText("View your profile, preferences and private conditions");
  // copy-free: The test seeds this OAuth client name.
  await expect(clientRow).toContainText("Ledger Test Client");
  await expect(page.getByTestId("ledger-clients-note")).toBeVisible();

  // The delivery endpoints stand under the connected AIs: each row says where
  // the events go, which app registered it and whether it receives.
  const endpoints = page.getByTestId("ai-delivery-endpoints");
  await expect(endpoints).toBeVisible();
  const byAppRow = page.getByTestId(`delivery-endpoint-row-${endpointIds.byApp}`);
  // copy-free: The test seeds this address.
  await expect(byAppRow).toContainText(`https://hooks.example.com/${suffix}`);
  // copy-free: The test seeds this OAuth client name.
  await expect(byAppRow).toContainText("Registered by Ledger Test Client on");
  await expect(page.getByTestId(`delivery-endpoint-state-${endpointIds.byApp}`)).toHaveText(
    "Receiving",
  );
  await expect(
    page.getByTestId(`delivery-endpoint-registrant-${endpointIds.unrecorded}`),
  ).toContainText("No record says which app registered it");

  // While the confirm is open the strip sits under the row's text at the
  // row's full width; the name and the date keep their width, and cancelling
  // restores the row.
  const shortRow = page.getByTestId(`oauth-connection-row-${shortClientId}`);
  await expect(shortRow).toContainText("Claude");
  const shortIdle = await rowGeometry(shortRow);
  await page.getByTestId(`revoke-start-oauth-${shortClientId}`).click();
  await expectStripBelowRowText(shortRow, shortIdle);
  await shortRow.locator("[data-confirm-cancel]").click();
  await expect(shortRow.locator("[data-confirm-armed]")).toHaveCount(0);
  expect(await rowGeometry(shortRow)).toEqual(shortIdle);

  // AC7: resting intent raises the dormancy sentence, hides nothing, and the
  // switch still writes.
  await page.goto("/conditions");
  await expect(page.getByTestId("shell-header")).toHaveAttribute("data-hydrated", "true");
  await page.getByTestId("conditions-mobility-not_looking").check();
  await expect
    .poll(async () =>
      withDb(
        async (client) =>
          (
            await client.query<{ resume: { mobility?: string } }>(
              "SELECT resume FROM persons WHERE id = $1",
              [candidate.id],
            )
          ).rows[0]?.resume.mobility,
      ),
    )
    .toBe("not_looking");
  await page.goto("/profile?settings=coordinator");
  await expect(page.getByTestId("ledger-dormant-note")).toBeVisible();
  await expect(page.getByTestId("ledger-item-slots")).toBeVisible();
  // Pressed from the keyboard: the save goes through and the focus is still
  // on the switch the person pressed.
  await page.getByTestId("ledger-toggle-slots").focus();
  await page.keyboard.press("Space");
  await expect(page.getByTestId("toast").first()).toContainText("Saved.");
  await expect(page.getByTestId("ledger-toggle-slots")).toHaveAttribute("aria-checked", "true");
  await expect(page.getByTestId("ledger-toggle-slots")).toBeFocused();

  // The connection's revoke is the same two-step revoke on the AI tab; the
  // row leaves the list and, back on the coordinator tab, the one item
  // stays exactly as it was.
  await page.getByTestId("settings-tab-ai").click();
  await page.getByTestId(`revoke-start-oauth-${clientId}`).click();
  // The question counts the delivery endpoints that leave with the app.
  // The sentence is one plural message; the pattern reads its count of one.
  await expect(page.getByTestId(`oauth-connection-row-${clientId}`)).toContainText(
    /This also deletes the 1 delivery endpoint that it registered\./,
  );
  // Confirmed from the keyboard: the row takes the pressed hand with it, and
  // the section the hand stood in holds the focus (the other row stays).
  await page.getByTestId(`revoke-submit-oauth-${clientId}`).focus();
  await page.keyboard.press("Enter");
  await expect(page.getByTestId(`oauth-connection-row-${clientId}`)).toHaveCount(0);
  await expect(page.getByTestId("ai-oauth-connections")).toBeFocused();
  // The revocation took the delivery endpoint that this app registered, and
  // the one with no recorded app stays.
  await expect(page.getByTestId("ai-connections-success")).toHaveText(
    /^Connection revoked\. 1 delivery endpoint deleted\.$/,
  );
  await expect(page.getByTestId(`delivery-endpoint-row-${endpointIds.byApp}`)).toHaveCount(0);
  await expect(page.getByTestId(`delivery-endpoint-row-${endpointIds.unrecorded}`)).toBeVisible();
  // The person deletes the other one from its own row: two steps, and the
  // list's frame takes the focus the pressed hand dropped with the last row.
  await page.getByTestId(`delivery-endpoint-delete-${endpointIds.unrecorded}`).click();
  await expect(endpoints).toContainText(
    "Deliveries to it stop, and its delivery history is deleted.",
  );
  await page.getByTestId(`delivery-endpoint-delete-confirm-${endpointIds.unrecorded}`).focus();
  await page.keyboard.press("Enter");
  await expect(endpoints).toHaveCount(0);
  expect(
    await withDb(
      async (client) =>
        (
          await client.query("SELECT 1 FROM person_webhook_endpoints WHERE person_id = $1", [
            candidate.id,
          ])
        ).rowCount,
    ),
  ).toBe(0);
  await page.getByTestId("settings-tab-coordinator").click();
  await expect(page).toHaveURL(/\/profile\?settings=coordinator$/);
  await expect(page.getByTestId("ledger-item-slots")).toBeVisible();
  await expect(page.getByTestId("ledger-toggle-slots")).toHaveAttribute("aria-checked", "true");
});

async function forcePhoneCode(email: string, code: string): Promise<void> {
  const { createHash } = await import("node:crypto");
  await withDb(async (client) => {
    const row = (
      await client.query<{ id: string }>(
        `SELECT r.id FROM phone_verification_requests r
           JOIN persons p ON p.id = r.person_id
          WHERE p.email = $1 AND r.consumed_at IS NULL`,
        [email],
      )
    ).rows[0];
    if (row === undefined) throw new Error("no active phone verification request");
    const hash = createHash("sha256").update(`${row.id}:${code}`).digest("hex");
    await client.query("UPDATE phone_verification_requests SET code_hash = $2 WHERE id = $1", [
      row.id,
      hash,
    ]);
  });
}

test("Verify a phone by pasting a six-digit code, cancel a change and confirm removal", async ({
  page,
}) => {
  const suffix = randomUUID().slice(0, 8);
  const email = `settings-phone-${suffix}@example.com`;
  await signIn(page, email, "Settings Phone");
  await page.goto("/profile?settings=account");
  await expect(page.getByTestId("shell-header")).toHaveAttribute("data-hydrated", "true");
  await expect(page.getByTestId("settings-modal")).toBeVisible();

  // Input stage: country select derived from the allowlist (JP only here).
  await expect(page.getByTestId("phone-input-stage")).toBeVisible();
  await expect(page.getByTestId("phone-country").locator("option")).toHaveCount(1);
  await page.getByTestId("phone-number-input").fill("090-1234-5678");
  await page.getByTestId("phone-send-code").click();

  // Code stage: the destination is named, resend sits at the right edge.
  await expect(page.getByTestId("phone-code-stage")).toBeVisible();
  // copy-free: The destination is the phone number entered above.
  await expect(page.getByTestId("phone-code-sent-to")).toContainText("+81 9012345678");
  await expect(page.getByTestId("phone-code-sent-to")).toContainText("We sent a 6-digit code to");
  await expect(page.getByTestId("phone-resend")).toBeVisible();
  await expect(page.getByTestId("phone-code-remaining")).toContainText("left");

  // A wrong code surfaces the refusal instead of silently doing nothing.
  await forcePhoneCode(email, "123456");
  const boxes = page.getByTestId("phone-code-input").locator("input");
  await boxes.first().click();
  await page.keyboard.type("999999"); // auto-advance walks the six boxes
  await page.getByTestId("phone-code-submit").click();
  await expect(page.getByTestId("phone-error")).toContainText("The code does not match.");

  // The right code, delivered as one 6-digit paste (D-024).
  await boxes.first().evaluate((el) => {
    const dt = new DataTransfer();
    dt.setData("text", "123456");
    el.dispatchEvent(new ClipboardEvent("paste", { clipboardData: dt, bubbles: true }));
  });
  await expect(boxes.last()).toHaveValue("6");
  await page.getByTestId("phone-code-submit").click();

  // Registered: the number with Change and Delete (D-014's contact face).
  await expect(page.getByTestId("phone-registered-row")).toBeVisible();
  // copy-free: The registered number comes from the candidate’s input.
  await expect(page.getByTestId("phone-value")).toHaveText("+81 9012345678");

  // Change turns the row into the input stage in place; cancel returns (D-015).
  await page.getByTestId("phone-change").click();
  await expect(page.getByTestId("phone-input-stage")).toBeVisible();
  await expect(page.getByTestId("phone-value")).toHaveCount(0);
  await page.getByTestId("phone-input-stage").getByRole("button", { name: "Cancel" }).click();
  await expect(page.getByTestId("phone-registered-row")).toBeVisible();

  // Deletion is the armed-confirm anatomy: question → danger verb.
  await page.getByTestId("phone-delete-start").click();
  await expect(
    page.getByText("Delete your phone number? Companies will see no number here"),
  ).toBeVisible();
  await page.getByTestId("phone-delete-confirm").click();
  await expect(page.getByTestId("phone-input-stage")).toBeVisible();
  expect(
    await withDb(async (client) =>
      Number(
        (
          await client.query<{ count: string }>(
            "SELECT count(*) AS count FROM persons WHERE email = $1 AND phone IS NOT NULL",
            [email],
          )
        ).rows[0]?.count,
      ),
    ),
  ).toBe(0);
});

test("Promote an authentication-only phone to a contact without verifying it again", async ({
  page,
}) => {
  const suffix = randomUUID().slice(0, 8);
  const email = `settings-phone-auth-${suffix}@example.com`;
  await signIn(page, email, "Settings Phone Auth");
  // Seed a verified number used only for two-factor authentication.
  await withDb((client) =>
    client.query(
      `UPDATE persons SET phone = '+818098765432',
         phone_contact_use = false
       WHERE email = $1`,
      [email],
    ),
  );
  await page.goto("/profile?settings=account");
  await expect(page.getByTestId("shell-header")).toHaveAttribute("data-hydrated", "true");
  await expect(page.getByTestId("settings-modal")).toBeVisible();

  await expect(page.getByTestId("phone-registered-row")).toBeVisible();
  // copy-free: The test seeds this verified number for authentication.
  await expect(page.getByTestId("phone-value")).toHaveText("+81 8098765432");
  await expect(page.getByTestId("phone-change")).toHaveCount(0);
  await expect(page.getByTestId("phone-delete-start")).toHaveCount(0);
  await page.getByTestId("phone-register-contact").click();

  // Promoted without re-verification (D-018): the contact verbs appear.
  await expect(page.getByTestId("phone-change")).toBeVisible();
  await expect(page.getByTestId("phone-delete-start")).toBeVisible();
  expect(
    await withDb(async (client) =>
      Number(
        (
          await client.query<{ count: string }>(
            `SELECT count(*) AS count FROM persons
              WHERE email = $1 AND phone_contact_use = true`,
            [email],
          )
        ).rows[0]?.count,
      ),
    ),
  ).toBe(1);
});

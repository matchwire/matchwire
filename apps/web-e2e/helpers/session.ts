import { createHash, randomBytes, randomUUID } from "node:crypto";
import { expect, type Page } from "@playwright/test";
import { withDb } from "./db.ts";
import { expectHydrated } from "./hydration.ts";
import { gotoToleratingAbort, retryUntilLanded } from "./navigation.ts";
import { isolateRateLimitBucket } from "./rate-limit.ts";
import { CANDIDATE_PROFILE_VERSION } from "@matchwire/schema";

/** One deterministic candidate password for the whole suite. */
export const E2E_PASSWORD = "e2e-password-123";

/**
 * Pre-computed better-auth scrypt hash OF `staff-${E2E_PASSWORD}` — seeding
 * staff accounts directly (the seedMembership posture: provisioning is the
 * bootstrap-admin/invitation flows' job, and staff-auth.spec.ts exercises
 * those; every other suite only needs a staff session to pass the realm
 * gates). Regenerate with:
 *   node -e "import('better-auth/crypto').then(async (m) => console.log(await m.hashPassword('staff-e2e-password-123')))"
 */
export const E2E_STAFF_PASSWORD = `staff-${E2E_PASSWORD}`;
/** Exported for seeds that write staff auth rows directly (a multi-organization world's staff cannot go through seedStaffAccount's LIMIT 1 organization resolution). */
export const E2E_STAFF_PASSWORD_HASH =
  "cbd502aadcd08ca6a17c2d047c2fa166:137686a83ee4e5440858233d35011911277dfde83e49c2c1ed29fed8e084243d58bf7aa51a8f8d09dbc2a909b9dc7867ae5b4d32fab8d15e51588d0e6df12de7";

/**
 * Structural slice of `pg`'s `Client` used by {@link seedStaffAccount} — the
 * `node --test` unit tests drive the seed with a recording fake (no browser,
 * no database), the same posture {@link StaffSignInPage} takes for the walk.
 */
export interface SeedDbClient {
  query<R = unknown>(sql: string, params?: unknown[]): Promise<{ rows: R[] }>;
}

/**
 * Staff seeded WITHOUT an `org_memberships` row — the negative space, declared
 * at the call site. Only three suites want it, and each asserts something that
 * a roster row would make untrue or unmeaning: the verification outsider (the
 * controls must not render and the forged POST must refuse), org.spec's
 * bootstrap guidance ("a STAFF session without any membership"), and the
 * pinless lane's landing. Everywhere else the default holds.
 */
export type StaffRosterOptions = { roster?: boolean };

/**
 * Idempotently seed a STAFF auth account (person find-or-create included)
 * with the suite staff password, on whatever database `client` points at —
 * the pinless signin-origin lane passes its own connection.
 *
 * The account joins the organization roster, because every product door onto
 * it (the bootstrap-admin grant, invitation acceptance, SSO provisioning)
 * writes an `org_memberships` row: a staff account without one is a state the
 * product does not leave behind, and the write seams that consult the roster —
 * `saveThreadWorkstate`'s assignee gate, `saveJobPeople`'s `not_org_member` —
 * refuse it. Pass `{ roster: false }` to declare the negative space.
 */
export async function seedStaffAccount(
  client: SeedDbClient,
  email: string,
  name = "E2E Staff",
  opts: StaffRosterOptions = {},
): Promise<void> {
  // The seeded organization is the FIRST one (bootstrap.spec.ts): suites
  // that seed companies of their own (consent, the match round) must never
  // move this pick, and a bare LIMIT 1 follows the heap, not the seed.
  const organization = (
    await client.query<{ id: string }>(
      "SELECT id FROM organizations ORDER BY created_at ASC LIMIT 1",
    )
  ).rows[0];
  if (organization === undefined) throw new Error("seed the organization before seedStaffAccount");
  let person = (
    await client.query<{ id: string }>("SELECT id FROM persons WHERE email = $1", [email])
  ).rows[0];
  if (person === undefined) {
    person = (
      await client.query<{ id: string }>(
        `INSERT INTO persons (name, email, resume)
           VALUES ($1, $2, $3) RETURNING id`,
        [
          name,
          email,
          JSON.stringify({ schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name } }),
        ],
      )
    ).rows[0];
  }
  const staff = (
    await client.query<{ id: string }>(
      "SELECT id FROM staff_auth_users WHERE organization_id = $1 AND email = $2",
      [organization.id, email],
    )
  ).rows[0];
  if (staff === undefined) {
    const user = (
      await client.query<{ id: string }>(
        `INSERT INTO staff_auth_users (organization_id, person_id, name, email, email_verified)
           VALUES ($1, $2, $3, $4, true) RETURNING id`,
        [organization.id, person?.id, name, email],
      )
    ).rows[0];
    await client.query(
      `INSERT INTO staff_auth_accounts (user_id, account_id, provider_id, password)
         VALUES ($1, $2, 'credential', $3)`,
      [user?.id, user?.id, E2E_STAFF_PASSWORD_HASH],
    );
  }
  if (opts.roster === false) return;
  // `member` is the only safe default: shell.server.ts derives isAdmin /
  // isEvaluator from the role, so a member and the membership-less status quo
  // behave identically on every staff surface. `admin` would turn org.spec's
  // 403 into a 200; `evaluator` would hit saveJobPeople's `not_full_staff`.
  // `onboarded_at` is mandatory — a NULL there sends every staff suite to
  // /org/ready through the gate. Idempotent by conflict clause, so a
  // suite that seeded its own row first keeps whatever role it chose.
  await client.query(
    `INSERT INTO org_memberships (organization_id, person_id, role, onboarded_at)
       VALUES ($1, $2, 'member', now())
     ON CONFLICT (organization_id, person_id) DO NOTHING`,
    [organization.id, person?.id],
  );
}

/**
 * Ensure the email has a STAFF auth account (person find-or-create included)
 * and sign in at /org/signin — the staff cookie then coexists with any
 * candidate cookie in the same browser (disjoint realms, ADR-0098).
 */
export async function signInStaff(
  page: Page,
  email: string,
  name = "E2E Staff",
  opts: StaffRosterOptions = {},
): Promise<void> {
  await withDb((client) => seedStaffAccount(client, email, name, opts));
  await staffSignInWalk(page, email);
}

/**
 * Staff sign-in lands on the staff home `/org`; the onboarding gate then walks a
 * not-yet-onboarded member onto
 * `/org/ready`. Tests that assert the exact landing (or the completion POST) navigate/act themselves.
 */
const STAFF_LANDING = /\/org$|\/org\/ready$/;

/**
 * Structural slice of `Page` for {@link staffSignInWalk} — `node --test`
 * unit tests drive the walk with a fake page (no browser, no database).
 */
export interface StaffSignInPage {
  url(): string;
  goto(url: string): Promise<unknown>;
  waitForURL(url: RegExp, options?: { timeout?: number }): Promise<void>;
  getByTestId(testId: string): { fill(value: string): Promise<void>; click(): Promise<void> };
  request: { post(url: string, options: { form: Record<string, string> }): Promise<unknown> };
  /** Absent on the unit tests' fake page, which reaches no server. */
  context?(): { setExtraHTTPHeaders(headers: Record<string, string>): Promise<void> };
}

/**
 * The /org/signin walk alone (no account seeding) — shared by `signInStaff`
 * and setups whose staff auth rows are seeded directly (the VRT find world,
 * where seedStaffAccount's LIMIT 1 organization resolution would pick the wrong
 * organization). Cold-boot resilient: the goto tolerates
 * `net::ERR_ABORTED` and a submit that misses the landing (hydration
 * resetting the controlled inputs) reruns the whole walk — email-first is a
 * two-step form, so a retry must restart from a fresh /org/signin.
 */
export async function staffSignInWalk(
  page: StaffSignInPage,
  email: string,
  // A session held by the account-state gates lands on /org/onboarding
  // instead of the ordinary staff landing (home gates its staff
  // branch too) — such setups pass their own landing.
  landing: RegExp = STAFF_LANDING,
): Promise<void> {
  // The walk sends from an address of its own (helpers/rate-limit.ts).
  const context = page.context?.();
  if (context !== undefined) await isolateRateLimitBucket(context);
  await retryUntilLanded(
    page,
    async () => {
      await gotoToleratingAbort(page, "/org/signin");
      if (!page.url().includes("/org/signin")) {
        // A leftover STAFF session bounces to the staff home — clear it and
        // retry. form: {} pins the urlencoded content-type — a body-less POST
        // gets a 415 from the react-router action and the session would survive.
        await page.request.post("/org/signout", { form: {} });
        await gotoToleratingAbort(page, "/org/signin");
      }
      // Email-first: the identify step routes a registered-IdP domain
      // to SSO server-side; every plain domain gets the password step.
      await page.getByTestId("org-signin-email").fill(email);
      await page.getByTestId("org-signin-continue").click();
      await page.getByTestId("org-signin-password").fill(E2E_STAFF_PASSWORD);
      await page.getByTestId("org-signin-submit").click();
    },
    landing,
  );
}

/**
 * Candidate sign-in/up PLUS a staff session for the same email — the shape
 * employer-journey suites use: one human, both realms, no signout dances.
 */
export async function signInBoth(
  page: Page,
  email = `e2e-${randomUUID()}@example.com`,
  name = "E2E User",
  opts: StaffRosterOptions = {},
): Promise<string> {
  await signIn(page, email, name);
  await signInStaff(page, email, name, opts);
  return email;
}

/**
 * Sign in with a fresh (or given) email; resolves once the landing renders (`/` for an onboarded account,
 * `/profile` otherwise). A first-seen email goes through
 * candidate sign-up (email+password only) and then has `name` stamped into the profile directly;
 * a known one signs in with the suite password.
 *
 * A fresh sign-up is not onboarded, so the candidate shell redirects every path outside `/profile`,
 * `/conditions`, and `/ready` back to `/profile`. Most suites need the normal onboarded application;
 * this helper therefore stamps `persons.onboarded_at` directly. Pass `{ onboarded: false }` when testing the
 * onboarding journey itself.
 */
export async function signIn(
  page: Page,
  email = `e2e-${randomUUID()}@example.com`,
  name = "E2E User",
  opts: { onboarded?: boolean } = {},
): Promise<string> {
  const known = await withDb(
    async (client) =>
      (await client.query("SELECT 1 FROM candidate_auth_users WHERE email = $1", [email])).rowCount,
  );
  // The default landing after sign-in is the candidate home `/`;
  // a person who has not finished onboarding is bounced to /profile by the
  // home's loader. A fresh sign-up is never onboarded; a known account is
  // whatever the database says (usually stamped by an earlier call).
  const isFreshSignUp = known === 0 || known === null;
  const onboarded = isFreshSignUp
    ? false
    : await withDb(
        async (client) =>
          (
            await client.query(
              `SELECT 1 FROM candidate_auth_users u JOIN persons p ON p.id = u.person_id
                  WHERE u.email = $1 AND p.onboarded_at IS NOT NULL`,
              [email],
            )
          ).rowCount === 1,
      );
  // A leftover candidate session bounces /signin to the home — clear it
  // first so multi-actor dances need no explicit signout choreography.
  // form: {} pins the urlencoded content-type (see staffSignInWalk).
  // The walk sends from an address of its own (helpers/rate-limit.ts).
  await isolateRateLimitBucket(page);
  await page.goto("/signin");
  if (!page.url().includes("/signin")) {
    await page.request.post("/signout", { form: {} });
  }
  if (isFreshSignUp) {
    // Sign-up is email+password only — no name field exists.
    await page.goto("/signin?mode=signup");
    await page.getByTestId("signup-email").fill(email);
    await page.getByTestId("signup-password").fill(E2E_PASSWORD);
    await page.getByTestId("signup-submit").click();
  } else {
    await page.goto("/signin");
    await page.getByTestId("signin-email").fill(email);
    await page.getByTestId("signin-password").fill(E2E_PASSWORD);
    await page.getByTestId("signin-submit").click();
  }
  if (onboarded) {
    await expect(page).toHaveURL("/");
  } else {
    await expect(page).toHaveURL(/\/profile$/);
  }
  if (isFreshSignUp) {
    // Sign-up creates a NAMELESS profile (the name is profile manual
    // input). Suites address candidates by name, so stamp it directly — the
    // same DB-stamp posture as onboarded_at below.
    await withDb((client) =>
      client.query(
        `UPDATE persons SET name = $2,
                resume = jsonb_set(resume, '{basics,name}', to_jsonb($2::text))
          WHERE email = $1 AND name = ''`,
        [email, name],
      ),
    );
  }
  if (opts.onboarded !== false) {
    // Idempotent stamp — a known (already-onboarded) email is a no-op.
    await withDb((client) =>
      client.query(
        "UPDATE persons SET onboarded_at = now() WHERE email = $1 AND onboarded_at IS NULL",
        [email],
      ),
    );
    if (isFreshSignUp) {
      // A fresh sign-up initially rendered the non-onboarded shell, so reload after stamping the database before
      // tests assert the onboarded navigation.
      await page.reload();
    }
  }
  // Land AND hydrate before handing the page back: the URL assertion
  // above is satisfied by the SSR response, so callers that click a
  // client-state control as their first act would race React's attach.
  await expectHydrated(page);
  return email;
}

/**
 * Seed a PENDING staff invitation directly and return its acceptance path
 * (`/org/invite?token=<token>`, D-232) — the URL no longer appears on the members page
 * (ADR-0245: it is copied from the row's menu), so suites that only need an
 * acceptable URL take it from the database, the seedMembership posture. The
 * organization is the inviter's (their roster row), `token_hash` is the
 * sha256 the acceptance lookup matches, and `token_sealed` stays NULL: this
 * helper never seals, so a seeded row offers no copy (the copy walk in
 * org.spec.ts issues its invitations through the modal instead). `expired`
 * seeds the row already a day past its expiry — the expired face (D-257)
 * the loader's SQL clock judges, and the row a resend revives.
 */
export async function seedStaffInvitation(
  client: SeedDbClient,
  input: {
    email: string;
    role: "admin" | "member" | "evaluator";
    invitedByPersonId: string;
    expired?: boolean;
  },
): Promise<string> {
  const membership = (
    await client.query<{ organization_id: string }>(
      "SELECT organization_id FROM org_memberships WHERE person_id = $1 ORDER BY created_at ASC LIMIT 1",
      [input.invitedByPersonId],
    )
  ).rows[0];
  if (membership === undefined) {
    throw new Error("seedStaffInvitation: the inviter holds no org_memberships row");
  }
  const token = randomBytes(32).toString("base64url");
  await client.query(
    `INSERT INTO org_staff_invitations (organization_id, email, role, token_hash, invited_by_person_id, expires_at)
       VALUES ($1, $2, $3, $4, $5, CASE WHEN $6 THEN now() - interval '1 day' ELSE now() + interval '7 days' END)`,
    [
      membership.organization_id,
      input.email.trim().toLowerCase(),
      input.role,
      createHash("sha256").update(token).digest("hex"),
      input.invitedByPersonId,
      input.expired === true,
    ],
  );
  return `/org/invite?token=${encodeURIComponent(token)}`;
}

export interface PersonRow {
  id: string;
  email: string;
  /** Use the oldest seeded organization for fixtures that need one. People are service-wide. */
  organizationId: string;
  resume: Record<string, unknown>;
}

export async function personByEmail(email: string): Promise<PersonRow> {
  const row = await withDb(async (client) => {
    const person = (
      await client.query<{ id: string; email: string; resume: Record<string, unknown> }>(
        "SELECT id, email, resume FROM persons WHERE email = $1",
        [email],
      )
    ).rows[0];
    if (person === undefined) return undefined;
    const organization = (
      await client.query<{ id: string }>(
        "SELECT id FROM organizations ORDER BY created_at ASC LIMIT 1",
      )
    ).rows[0];
    if (organization === undefined) throw new Error("no organization seeded");
    return {
      id: person.id,
      email: person.email,
      organizationId: organization.id,
      resume: person.resume,
    };
  });
  if (row === undefined) throw new Error(`no person for ${email}`);
  return row;
}

/** The session and user tables of each realm (ADR-0098). */
const REALM_TABLES = {
  candidate: { sessions: "candidate_auth_sessions", users: "candidate_auth_users" },
  staff: { sessions: "staff_auth_sessions", users: "staff_auth_users" },
} as const;

/**
 * Make every session of the email, in the realm named, no longer recent
 * (docs/decisions/0273): its last verification an hour ago, past the fifteen
 * minutes. A walk that needs the two-factor start's password field opens it
 * this way, so whether the field is drawn never rests on how long the run has
 * been going; a walk that needs the face without it signs in right before.
 */
export async function ageVerification(
  realm: keyof typeof REALM_TABLES,
  email: string,
): Promise<void> {
  const { sessions, users } = REALM_TABLES[realm];
  await withDb(async (client) => {
    const aged = await client.query(
      `UPDATE ${sessions} SET last_verified_at = now() - interval '1 hour'
        WHERE user_id IN (SELECT id FROM ${users} WHERE email = $1)`,
      [email],
    );
    if (aged.rowCount === 0) throw new Error(`no ${realm} session for ${email}`);
  });
}

/**
 * Make every session of the email, in the realm named, verified this instant,
 * as a sign-in leaves it (docs/decisions/0273 decision 2). A run outlasts the
 * fifteen minutes, so a captured session's own age never decides whether the
 * two-factor start draws its password field; a walk or shot of the face
 * without it calls this right before, and the face with it calls
 * {@link ageVerification}.
 */
export async function verifyNow(realm: keyof typeof REALM_TABLES, email: string): Promise<void> {
  const { sessions, users } = REALM_TABLES[realm];
  await withDb(async (client) => {
    const verified = await client.query(
      `UPDATE ${sessions} SET last_verified_at = now()
        WHERE user_id IN (SELECT id FROM ${users} WHERE email = $1)`,
      [email],
    );
    if (verified.rowCount === 0) throw new Error(`no ${realm} session for ${email}`);
  });
}

export async function profileVersions(personId: string): Promise<number[]> {
  return await withDb(async (client) =>
    (
      await client.query<{ version: number }>(
        "SELECT version FROM profile_versions WHERE person_id = $1 ORDER BY version",
        [personId],
      )
    ).rows.map((row) => row.version),
  );
}

/** Queued `rag:reindex_person` payloads for one person (ids-only by contract). */
export async function reindexPayloads(personId: string): Promise<Record<string, unknown>[]> {
  return await withDb(async (client) =>
    (
      await client.query<{ payload: Record<string, unknown> }>(
        // The public `jobs` view hides payloads; assert on the private
        // table; queue payloads contain identifiers only, so nothing sensitive.
        `SELECT j.payload
             FROM graphile_worker._private_jobs j
             JOIN graphile_worker._private_tasks t ON t.id = j.task_id
            WHERE t.identifier = 'rag:reindex_person'`,
      )
    ).rows
      .map((row) => row.payload)
      .filter((payload) => payload.personId === personId),
  );
}

/**
 * Sign out through the shell context menu, the only signout surface allowed
 * by design:check rule 8.
 * The Radix menu needs React attached, so wait for the hydration beacon first.
 */
export async function signOutViaShell(page: Page): Promise<void> {
  await expect(page.getByTestId("shell-header")).toHaveAttribute("data-hydrated", "true");
  await page.getByTestId("shell-context-trigger").click();
  await page.getByTestId("shell-signout").click();
}

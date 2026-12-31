import { observeAuth } from "../testing/auth-attempts";
import { randomUUID } from "node:crypto";
import {
  closeDb,
  createPurposeSealer,
  createStaffInvitation,
  createStaffInvitationSealer,
  getDb,
  organizations,
  orgMemberships,
  orgStaffInvitations,
  persons,
  staffAuthAccounts,
  staffAuthTwoFactors,
  staffAuthUsers,
} from "@matchwire/db";
import { createTestDb, first, type TestDb, truncateAll } from "@matchwire/db/testing";
import { APIError } from "better-auth/api";
import { hashPassword } from "better-auth/crypto";
import { eq } from "drizzle-orm";
import { generateSync } from "otplib";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { getCandidateSession } from "../session.server";
import { getStaffSession, requireStaffSession, signOutStaffHeaders } from "../staff-session.server";
import { sealBytesAsText, tamperedSeal } from "../testing/totp";
import { signUpCandidate } from "./candidate-actions.server";
import { makeCandidateAuth } from "./candidate.server";
import { PASSWORD_REUSED_CODE } from "./password-ban.server";
import {
  acceptInvitation,
  changeStaffPassword,
  disableStaffTwoFactor,
  enableStaffTwoFactor,
  openStaffTwoFactorSetup,
  sealStaffTwoFactorSetup,
  signInStaff,
  verifyStaffTotp,
  verifyStaffTwoFactorSetup,
} from "./staff-actions.server";
import { getStaffAuth, resolveStaffAuthSecret } from "./staff.server";
import { CANDIDATE_PROFILE_VERSION } from "@matchwire/schema";

/**
 * Staff-realm acceptance at the real-DB seam (ADR-0056): the realm
 * is invite-only end to end, the TOTP dance completes server-side, the
 * cross-realm password ban refuses BOTH directions, and the two sessions
 * are structurally disjoint (cookies, secrets, signout).
 */

let t: TestDb;
let previousUrl: string | undefined;
let organizationId: string;
let inviterId: string;

beforeAll(async () => {
  t = await createTestDb();
  previousUrl = process.env.DATABASE_URL;
  process.env.DATABASE_URL = t.url;
  await closeDb();
});
afterAll(async () => {
  await closeDb();
  if (previousUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = previousUrl;
  await t.drop();
});
beforeEach(async () => {
  await truncateAll(t.db);
  organizationId = first(
    await t.db
      .insert(organizations)
      .values({ name: "organization A", requireStaffTwoFactor: false })
      .returning(),
  ).id;
  inviterId = first(
    await t.db
      .insert(persons)
      .values({
        name: "Inviter",
        email: `inviter-${randomUUID()}@example.com`,
        resume: { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name: "Inviter" } },
      })
      .returning(),
  ).id;
});

const uniqueEmail = () => `staff-${randomUUID()}@example.com`;

const enRequest = (url: string) => new Request(url, { headers: { "accept-language": "en" } });

function requestWithCookies(headers: Headers, url = "http://localhost/jobs"): Request {
  const cookie = headers
    .getSetCookie()
    .map((line) => line.split(";")[0])
    .join("; ");
  return new Request(url, { headers: { cookie } });
}

async function invitedStaff(email = uniqueEmail(), password = "staff password 123") {
  const created = await createStaffInvitation(
    getDb(),
    { organizationId },
    {
      email,
      role: "member",
      invitedByPersonId: inviterId,
    },
  );
  const accepted = await acceptInvitation(enRequest("http://localhost/org/invite"), {
    token: created.token,
    name: "Staff Member",
    password,
  });
  expect(accepted.ok).toBe(true);
  return { email, password };
}

describe("invite-only entrance", () => {
  it("the public sign-up endpoint is rejected by the server API", async () => {
    await expect(
      getStaffAuth().api.signUpEmail({
        body: { email: uniqueEmail(), password: "whatever 123", name: "X" },
      }),
    ).rejects.toBeInstanceOf(APIError);
    expect(await t.db.select().from(staffAuthUsers)).toHaveLength(0);
  });

  it("an unanchored internal user creation is refused by the create hook", async () => {
    const ctx = await getStaffAuth().$context;
    await expect(
      ctx.internalAdapter.createUser(
        { email: uniqueEmail(), name: "No Anchor" },
        { method: "email-password" },
      ),
    ).rejects.toBeInstanceOf(APIError);
    expect(await t.db.select().from(staffAuthUsers)).toHaveLength(0);
  });

  it("invitation acceptance creates person+membership+account and sign-in works", async () => {
    const { email, password } = await invitedStaff();
    const { calls } = await observeAuth();
    const [staffUser] = await t.db.select().from(staffAuthUsers);
    expect(staffUser?.email).toBe(email);
    const memberships = await t.db.select().from(orgMemberships);
    expect(memberships.some((row) => row.personId === staffUser?.personId)).toBe(true);

    const signedIn = await signInStaff(enRequest("http://localhost/org/signin"), {
      email,
      password,
    });
    expect(signedIn.ok).toBe(true);
    if (!signedIn.ok) return;
    expect(signedIn.twoFactorPending).toBe(false);
    const session = await getStaffSession(requestWithCookies(signedIn.headers));
    expect(session?.personId).toBe(staffUser?.personId);
    expect(session?.organizationId).toBe(organizationId);
    expect(calls.map((c) => c.event)).toEqual(["login"]);
    expect(calls[0]).toMatchObject({
      realm: "staff",
      accountId: staffUser?.id,
      personId: staffUser?.personId,
    });
  });
});

describe("an acceptance and the connection pool", () => {
  it("completes on one connection while every other connection of the pool is busy", async () => {
    const created = await createStaffInvitation(
      getDb(),
      { organizationId },
      { email: uniqueEmail(), role: "member", invitedByPersonId: inviterId },
    );
    // Submissions of one link arriving together each hold a connection while
    // they queue on the invitation row. The one that holds the row has to
    // finish on the connection it already has.
    const pool = (
      getDb() as unknown as {
        $client: { options: { max: number }; connect(): Promise<{ release(): void }> };
      }
    ).$client;
    const busy = await Promise.all(
      Array.from({ length: pool.options.max - 1 }, () => pool.connect()),
    );
    try {
      const accepted = await Promise.race([
        acceptInvitation(enRequest("http://localhost/org/invite"), {
          token: created.token,
          name: "Staff Member",
          password: "staff password 123",
        }),
        new Promise<"waited for a second connection">((resolve) =>
          setTimeout(() => resolve("waited for a second connection"), 15_000),
        ),
      ]);
      expect(accepted).toMatchObject({ ok: true });
    } finally {
      for (const client of busy) client.release();
    }
  });
});

describe("two coexisting organizations", () => {
  it("each org's staff signs into ITS own org, and acceptance follows the token's org", async () => {
    const orgB = first(
      await t.db
        .insert(organizations)
        .values({ name: "organization B", requireStaffTwoFactor: false })
        .returning(),
    ).id;

    // Staff A joins organization A (the helper's org); staff B is invited into
    // organization B — the invitation TOKEN carries the org, not the row count.
    const staffA = await invitedStaff();
    const emailB = uniqueEmail();
    const passwordB = "staff password B 123";
    const invitationB = await createStaffInvitation(
      getDb(),
      { organizationId: orgB },
      { email: emailB, role: "member", invitedByPersonId: inviterId },
    );
    const acceptedB = await acceptInvitation(enRequest("http://localhost/org/invite"), {
      token: invitationB.token,
      name: "Company B Staff",
      password: passwordB,
    });
    expect(acceptedB.ok).toBe(true);
    const [staffUserB] = await t.db
      .select()
      .from(staffAuthUsers)
      .where(eq(staffAuthUsers.email, emailB));
    expect(staffUserB?.organizationId).toBe(orgB);

    // Staff org attribution never depends on the organizations row count:
    // each account's session resolves to ITS org under coexistence.
    const signedInA = await signInStaff(enRequest("http://localhost/org/signin"), {
      email: staffA.email,
      password: staffA.password,
    });
    expect(signedInA.ok).toBe(true);
    if (!signedInA.ok) return;
    const sessionA = await getStaffSession(requestWithCookies(signedInA.headers));
    expect(sessionA?.organizationId).toBe(organizationId);

    const signedInB = await signInStaff(enRequest("http://localhost/org/signin"), {
      email: emailB,
      password: passwordB,
    });
    expect(signedInB.ok).toBe(true);
    if (!signedInB.ok) return;
    const sessionB = await getStaffSession(requestWithCookies(signedInB.headers));
    expect(sessionB?.organizationId).toBe(orgB);
  });
});

describe("cross-realm password reuse ban in both directions", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("candidate password X → staff acceptance with X refused, different password succeeds", async () => {
    const email = uniqueEmail();
    const candidatePassword = "shared secret pass 1";
    const signedUp = await signUpCandidate(enRequest("http://localhost/signin"), {
      email,
      password: candidatePassword,
    });
    expect(signedUp.ok).toBe(true);

    const created = await createStaffInvitation(
      getDb(),
      { organizationId },
      {
        email,
        role: "member",
        invitedByPersonId: inviterId,
      },
    );
    const reused = await acceptInvitation(enRequest("http://localhost/org/invite"), {
      token: created.token,
      name: "Dual Role User",
      password: candidatePassword,
    });
    expect(reused.ok).toBe(false);
    if (!reused.ok) expect(reused.error).toContain("your other matchwire account");
    // The refusal left nothing behind: no login, no seat, the invitation unused.
    expect(await t.db.select().from(staffAuthUsers)).toHaveLength(0);
    expect(await t.db.select().from(orgMemberships)).toHaveLength(0);
    expect(first(await t.db.select().from(orgStaffInvitations)).acceptedAt).toBeNull();

    // The same link with another password gets them in, and they can sign in.
    const different = await acceptInvitation(enRequest("http://localhost/org/invite"), {
      token: created.token,
      name: "Dual Role User",
      password: "a different pass 2",
    });
    expect(different.ok).toBe(true);
    expect(await t.db.select().from(orgMemberships)).toHaveLength(1);
    const signedIn = await signInStaff(enRequest("http://localhost/org/signin"), {
      email,
      password: "a different pass 2",
    });
    expect(signedIn.ok).toBe(true);
  });

  it("staff password Y → candidate sign-up with Y refused", async () => {
    const email = uniqueEmail();
    const staffPassword = "staff only pass 9";
    await invitedStaff(email, staffPassword);

    const reused = await signUpCandidate(enRequest("http://localhost/signin"), {
      email,
      password: staffPassword,
    });
    expect(reused.ok).toBe(false);
    if (!reused.ok) expect(reused.error).toContain("your other matchwire account");

    const fine = await signUpCandidate(enRequest("http://localhost/signin"), {
      email,
      password: "candidate pass 3",
    });
    expect(fine.ok).toBe(true);
  });

  it("RESET-password to the other realm's password is refused too (pins the reset-password:<token> lookup)", async () => {
    const email = uniqueEmail();
    const staffPassword = "staff reset probe 8";
    await invitedStaff(email, staffPassword);
    const fine = await signUpCandidate(enRequest("http://localhost/signin"), {
      email,
      password: "candidate pass 4",
    });
    expect(fine.ok).toBe(true);

    // SMTP-on candidate instance (same tables/db): request a reset link the
    // way the product does, server-side — the mailed link takes its origin
    // from the public-origin pin.
    vi.stubEnv("BETTER_AUTH_URL", "http://localhost");
    const sendMail = vi.fn(async (_mail: { to: string; subject: string; text: string }) => {});
    const auth = makeCandidateAuth(
      getDb(),
      { MW_SMTP_URL: "smtp://localhost:1025", MW_SMTP_FROM: "auth@example.com" },
      sendMail,
    );
    const requested = await auth.api.requestPasswordReset({
      body: { email, redirectTo: "/reset-password" },
      headers: new Headers({ origin: "http://localhost" }),
      request: new Request("http://localhost/forgot-password"),
      asResponse: false,
    });
    expect(requested.status).toBe(true);
    const text = sendMail.mock.calls[0]?.[0]?.text ?? "";
    const link = text.match(/https?:\/\/\S+/)?.[0] as string;
    // The mailed link is the page itself with the token in its query.
    const token = new URL(link).searchParams.get("token") as string;
    expect(token).toBeTruthy();

    // Resetting to the STAFF password is the one stable refusal — this pins
    // better-auth's `reset-password:<token>` verification identifier: if an
    // upgrade changes the format, the hook fails open and THIS test fails.
    await expect(
      auth.api.resetPassword({ body: { newPassword: staffPassword, token } }),
    ).rejects.toMatchObject({ body: { code: PASSWORD_REUSED_CODE } });

    // A different password goes through on the same token.
    const done = await auth.api.resetPassword({
      body: { newPassword: "a fresh reset pass 5", token },
    });
    expect(done).toBeTruthy();
  });
});

describe("TOTP two-factor authentication", () => {
  it("enable → activate → the sign-in dance demands the code → session lands", async () => {
    const { email, password } = await invitedStaff();
    const signedIn = await signInStaff(enRequest("http://localhost/org/signin"), {
      email,
      password,
    });
    expect(signedIn.ok).toBe(true);
    if (!signedIn.ok) return;
    const { calls } = await observeAuth();
    const sessionRequest = () => requestWithCookies(signedIn.headers);

    const enabled = await enableStaffTwoFactor(sessionRequest(), { password });
    expect(enabled.ok).toBe(true);
    if (!enabled.ok) return;
    expect(enabled.backupCodes.length).toBeGreaterThan(0);
    const secret = new URL(enabled.totpUri).searchParams.get("secret");
    expect(secret).toBeTruthy();

    const activated = await verifyStaffTwoFactorSetup(sessionRequest(), {
      code: generateSync({ secret: secret as string }),
    });
    expect(activated.ok).toBe(true);
    const [user] = await t.db.select().from(staffAuthUsers).where(eq(staffAuthUsers.email, email));
    expect(user?.twoFactorEnabled).toBe(true);

    // Fresh sign-in now hands back the TOTP step, not a session.
    const secondSignIn = await signInStaff(enRequest("http://localhost/org/signin"), {
      email,
      password,
    });
    expect(secondSignIn.ok).toBe(true);
    if (!secondSignIn.ok) return;
    expect(secondSignIn.twoFactorPending).toBe(true);
    expect(await getStaffSession(requestWithCookies(secondSignIn.headers))).toBeNull();

    const wrong = await verifyStaffTotp(requestWithCookies(secondSignIn.headers), {
      code: "000000",
    });
    expect(wrong.ok).toBe(false);

    expect(calls).toEqual([]);
    const completed = await verifyStaffTotp(requestWithCookies(secondSignIn.headers), {
      code: generateSync({ secret: secret as string }),
    });
    expect(completed.ok).toBe(true);
    if (!completed.ok) return;
    expect(await getStaffSession(requestWithCookies(completed.headers))).not.toBeNull();
    expect(calls.map((c) => c.event)).toEqual(["login"]);
  });

  it("uses the current-password error for password-only actions and reserves sign-in copy for /org/signin", async () => {
    const { email, password } = await invitedStaff();
    const signedIn = await signInStaff(enRequest("http://localhost/org/signin"), {
      email,
      password,
    });
    expect(signedIn.ok).toBe(true);
    if (!signedIn.ok) return;
    const enSession = (headers: Headers) => {
      const request = requestWithCookies(headers);
      request.headers.set("accept-language", "en");
      return request;
    };

    const wrongStart = await enableStaffTwoFactor(enSession(signedIn.headers), {
      password: "wrong password 999",
    });
    expect(wrongStart).toMatchObject({
      ok: false,
      error: "The current password is incorrect.",
    });

    const enabled = await enableStaffTwoFactor(enSession(signedIn.headers), { password });
    expect(enabled.ok).toBe(true);
    if (!enabled.ok) return;
    const secret = new URL(enabled.totpUri).searchParams.get("secret") as string;
    const activated = await verifyStaffTwoFactorSetup(enSession(signedIn.headers), {
      code: generateSync({ secret }),
    });
    expect(activated.ok).toBe(true);
    if (!activated.ok) return;

    const wrongDisable = await disableStaffTwoFactor(enSession(activated.headers), {
      password: "wrong password 999",
    });
    expect(wrongDisable).toMatchObject({
      ok: false,
      error: "The current password is incorrect.",
    });
    // Re-registration is the same hand as starting.
    const wrongReenroll = await enableStaffTwoFactor(enSession(activated.headers), {
      password: "wrong password 999",
    });
    expect(wrongReenroll).toMatchObject({
      ok: false,
      error: "The current password is incorrect.",
    });

    // Negative pin: sign-in asks for BOTH, and keeps saying so.
    const wrongSignIn = await signInStaff(enRequest("http://localhost/org/signin"), {
      email,
      password: "wrong password 999",
    });
    expect(wrongSignIn).toMatchObject({
      ok: false,
      error: "Incorrect email address or password.",
    });
  });

  it("requires a key to seal enrollment data and accepts only opaque, fresh tokens for the current user and enrollment", async () => {
    const { email, password } = await invitedStaff();
    const signedIn = await signInStaff(enRequest("http://localhost/org/signin"), {
      email,
      password,
    });
    expect(signedIn.ok).toBe(true);
    if (!signedIn.ok) return;
    const [user] = await t.db.select().from(staffAuthUsers).where(eq(staffAuthUsers.email, email));
    const authUserId = user?.id as string;
    const material = {
      totpUri: "otpauth://totp/x?secret=JBSWY3DPEHPK3PXP",
      backupCodes: ["aB3dE-fG7hI"],
    };

    // Nothing to bind to before a registration exists.
    expect(await sealStaffTwoFactorSetup(authUserId, material)).toBeNull();

    const enabled = await enableStaffTwoFactor(requestWithCookies(signedIn.headers), { password });
    expect(enabled.ok).toBe(true);
    const now = 1_000_000;
    const seal = (await sealStaffTwoFactorSetup(authUserId, material, now)) as string;
    // Ciphertext: nothing of the material is readable off the seal, as
    // text or as decoded bytes.
    for (const carried of [seal, sealBytesAsText(seal)]) {
      expect(carried).not.toContain("JBSWY3DPEHPK3PXP");
      expect(carried).not.toContain("otpauth");
      expect(carried).not.toContain("aB3dE-fG7hI");
    }

    expect(await openStaffTwoFactorSetup(authUserId, seal, now)).toEqual(material);
    // Fresh until the half hour is up, then the password step again.
    expect(await openStaffTwoFactorSetup(authUserId, seal, now + 30 * 60 * 1000 - 1)).toEqual(
      material,
    );
    expect(await openStaffTwoFactorSetup(authUserId, seal, now + 30 * 60 * 1000)).toBeNull();
    // Another account, a flipped bit, not a seal at all, absent, oversized.
    expect(await openStaffTwoFactorSetup(randomUUID(), seal, now)).toBeNull();
    expect(await openStaffTwoFactorSetup(authUserId, tamperedSeal(seal), now)).toBeNull();
    expect(await openStaffTwoFactorSetup(authUserId, tamperedSeal(seal, "tag"), now)).toBeNull();
    expect(await openStaffTwoFactorSetup(authUserId, material.totpUri, now)).toBeNull();
    expect(await openStaffTwoFactorSetup(authUserId, null, now)).toBeNull();
    expect(await openStaffTwoFactorSetup(authUserId, "", now)).toBeNull();
    expect(await openStaffTwoFactorSetup(authUserId, "a".repeat(9000), now)).toBeNull();

    // A payload that would pass every check, minted WITHOUT this purpose's
    // key, never opens: plain, merely encoded, dressed in the seal's shape,
    // or sealed for another purpose under the same root secret.
    const [registration] = await t.db
      .select({ id: staffAuthTwoFactors.id })
      .from(staffAuthTwoFactors)
      .where(eq(staffAuthTwoFactors.userId, authUserId));
    const payload = JSON.stringify({
      authUserId,
      registrationId: registration?.id,
      expiresAt: now + 60_000,
      ...material,
    });
    const [version, iv, , tag] = seal.split(".") as [string, string, string, string];
    const forgeries = [
      payload,
      Buffer.from(payload).toString("hex"),
      Buffer.from(payload).toString("base64url"),
      [version, iv, Buffer.from(payload).toString("base64url"), tag].join("."),
      createStaffInvitationSealer(resolveStaffAuthSecret(process.env)).seal(payload),
    ];
    for (const forged of forgeries) {
      expect(await openStaffTwoFactorSetup(authUserId, forged, now)).toBeNull();
    }
    // The account binding, on its own: under the REAL key the same payload
    // opens for its account, and one naming another account — over this
    // very registration row — does not.
    const realKey = createPurposeSealer(
      resolveStaffAuthSecret(process.env),
      "matchwire/staff-two-factor-setup/v1",
    );
    expect(await openStaffTwoFactorSetup(authUserId, realKey.seal(payload), now)).toEqual(material);
    const forAnother = JSON.stringify({ ...JSON.parse(payload), authUserId: randomUUID() });
    expect(await openStaffTwoFactorSetup(authUserId, realKey.seal(forAnother), now)).toBeNull();

    // Sealing never throws: the registration is already written when it
    // runs, so a failure (here the lookup refuses a malformed id) is a page
    // without a carrier, not an error page.
    expect(await sealStaffTwoFactorSetup("not-a-uuid", material, now)).toBeNull();

    // Starting over replaces the stored registration and voids the seal.
    const again = await enableStaffTwoFactor(requestWithCookies(signedIn.headers), { password });
    expect(again.ok).toBe(true);
    expect(await openStaffTwoFactorSetup(authUserId, seal, now)).toBeNull();
  });

  it("a default-created org (no explicit flag) already enforces the gate", async () => {
    // Rebuild the world with an org that inherits the column default
    // instead of the fixture's explicit opt-out.
    await truncateAll(t.db);
    organizationId = first(
      await t.db.insert(organizations).values({ name: "defaulted organization" }).returning(),
    ).id;
    inviterId = first(
      await t.db
        .insert(persons)
        .values({
          name: "Inviter",
          email: `inviter-${randomUUID()}@example.com`,
          resume: { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name: "Inviter" } },
        })
        .returning(),
    ).id;
    const { email, password } = await invitedStaff();
    const signedIn = await signInStaff(enRequest("http://localhost/org/signin"), {
      email,
      password,
    });
    expect(signedIn.ok).toBe(true);
    if (!signedIn.ok) return;

    // TOTP-less, non-SSO session → held at the onboarding page without any
    // per-test `set({ requireStaffTwoFactor: true })`.
    const thrown = await requireStaffSession(requestWithCookies(signedIn.headers)).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(thrown).toMatchObject({ status: 302 });
    expect((thrown as Response).headers.get("Location")).toBe("/org/onboarding?returnTo=%2Fjobs");
    // The onboarding page itself stays reachable (forced onboarding, not
    // a lockout).
    const session = await requireStaffSession(requestWithCookies(signedIn.headers), {
      skipTwoFactorGate: true,
    });
    expect(session.email).toBe(email);
  });
});

describe("candidate and staff session separation", () => {
  it("candidate and staff sessions coexist on distinct cookies; one signout never touches the other", async () => {
    const email = uniqueEmail();
    const candidate = await signUpCandidate(enRequest("http://localhost/signin"), {
      email,
      password: "candidate pass 5",
    });
    expect(candidate.ok).toBe(true);
    if (!candidate.ok) return;
    const staff = await invitedStaff(uniqueEmail(), "staff pass 6");
    const staffSignIn = await signInStaff(enRequest("http://localhost/org/signin"), {
      email: staff.email,
      password: staff.password,
    });
    expect(staffSignIn.ok).toBe(true);
    if (!staffSignIn.ok) return;

    const candidateCookie = candidate.headers.getSetCookie().join("; ");
    const staffCookie = staffSignIn.headers.getSetCookie().join("; ");
    expect(candidateCookie).toContain("mw-cand.session_token");
    expect(staffCookie).toContain("mw-staff.session_token");
    expect(candidateCookie).not.toContain("mw-staff");
    expect(staffCookie).not.toContain("mw-cand");

    // One browser, both cookies: each realm resolves its own.
    const merged = [
      ...candidate.headers.getSetCookie().map((line) => line.split(";")[0]),
      ...staffSignIn.headers.getSetCookie().map((line) => line.split(";")[0]),
    ].join("; ");
    const bothRequest = () => new Request("http://localhost/", { headers: { cookie: merged } });
    expect(await getCandidateSession(bothRequest())).not.toBeNull();
    expect(await getStaffSession(bothRequest())).not.toBeNull();

    // Staff signout: candidate survives.
    await getStaffAuth().api.signOut({ headers: bothRequest().headers });
    expect(await getCandidateSession(bothRequest())).not.toBeNull();
    expect(await getStaffSession(bothRequest())).toBeNull();
  });
});

describe("staff password change", () => {
  const NEW_PASSWORD = "a brand new pass 7";
  const enRequestWithCookies = (headers: Headers) => {
    const cookie = headers
      .getSetCookie()
      .map((line) => line.split(";")[0])
      .join("; ");
    return new Request("http://localhost/org/security", {
      headers: { cookie, "accept-language": "en" },
    });
  };

  it("changes the password: rotated session continues, OTHER sessions die, old password dies", async () => {
    const { email, password } = await invitedStaff();
    const otherSignIn = await signInStaff(enRequest("http://localhost/org/signin"), {
      email,
      password,
    });
    expect(otherSignIn.ok).toBe(true);
    if (!otherSignIn.ok) return;
    const signedIn = await signInStaff(enRequest("http://localhost/org/signin"), {
      email,
      password,
    });
    expect(signedIn.ok).toBe(true);
    if (!signedIn.ok) return;

    const changed = await changeStaffPassword(enRequestWithCookies(signedIn.headers), {
      currentPassword: password,
      newPassword: NEW_PASSWORD,
      confirmPassword: NEW_PASSWORD,
    });
    expect(changed.ok).toBe(true);
    if (!changed.ok) return;

    // The rotated cookie keeps THIS session alive (revokeOtherSessions: true)…
    expect(await getStaffSession(requestWithCookies(changed.headers))).not.toBeNull();
    // …while every other session is revoked.
    expect(await getStaffSession(requestWithCookies(otherSignIn.headers))).toBeNull();

    // The old password is dead; the new one signs in.
    const oldSignIn = await signInStaff(enRequest("http://localhost/org/signin"), {
      email,
      password,
    });
    expect(oldSignIn.ok).toBe(false);
    const newSignIn = await signInStaff(enRequest("http://localhost/org/signin"), {
      email,
      password: NEW_PASSWORD,
    });
    expect(newSignIn.ok).toBe(true);
  });

  it("a wrong current password is refused with the targeted message and nothing changes", async () => {
    const { email, password } = await invitedStaff();
    const signedIn = await signInStaff(enRequest("http://localhost/org/signin"), {
      email,
      password,
    });
    expect(signedIn.ok).toBe(true);
    if (!signedIn.ok) return;
    const refused = await changeStaffPassword(enRequestWithCookies(signedIn.headers), {
      currentPassword: "not the password 1",
      newPassword: NEW_PASSWORD,
      confirmPassword: NEW_PASSWORD,
    });
    expect(refused.ok).toBe(false);
    if (!refused.ok) expect(refused.error).toBe("The current password is incorrect.");
    expect(
      (await signInStaff(enRequest("http://localhost/org/signin"), { email, password })).ok,
    ).toBe(true);
    expect(
      (
        await signInStaff(enRequest("http://localhost/org/signin"), {
          email,
          password: NEW_PASSWORD,
        })
      ).ok,
    ).toBe(false);
  });

  it("refuses a too-short new password and keeps the old password", async () => {
    const { email, password } = await invitedStaff();
    const signedIn = await signInStaff(enRequest("http://localhost/org/signin"), {
      email,
      password,
    });
    expect(signedIn.ok).toBe(true);
    if (!signedIn.ok) return;
    const refused = await changeStaffPassword(enRequestWithCookies(signedIn.headers), {
      currentPassword: password,
      newPassword: "short",
      confirmPassword: "short",
    });
    expect(refused.ok).toBe(false);
    if (!refused.ok) expect(refused.error).toBe("Password must be at least 8 characters.");
    expect(
      (await signInStaff(enRequest("http://localhost/org/signin"), { email, password })).ok,
    ).toBe(true);
  });

  it("refuses changing to the same person's candidate password under ADR-0098", async () => {
    const email = uniqueEmail();
    const candidatePassword = "cross realm pass 3";
    const signedUp = await signUpCandidate(enRequest("http://localhost/signin"), {
      email,
      password: candidatePassword,
    });
    expect(signedUp.ok).toBe(true);
    const { password: staffPassword } = await invitedStaff(email, "staff side pass 4");
    const signedIn = await signInStaff(enRequest("http://localhost/org/signin"), {
      email,
      password: staffPassword,
    });
    expect(signedIn.ok).toBe(true);
    if (!signedIn.ok) return;
    const refused = await changeStaffPassword(enRequestWithCookies(signedIn.headers), {
      currentPassword: staffPassword,
      newPassword: candidatePassword,
      confirmPassword: candidatePassword,
    });
    expect(refused.ok).toBe(false);
    if (!refused.ok) expect(refused.error).toContain("your other matchwire account");
    // The staff password is unchanged.
    expect(
      (
        await signInStaff(enRequest("http://localhost/org/signin"), {
          email,
          password: staffPassword,
        })
      ).ok,
    ).toBe(true);
  });
});

describe("forced first password change", () => {
  const INITIAL_PASSWORD = "bootstrap initial 12";
  const enRequestWithCookies = (headers: Headers, url = "http://localhost/jobs") => {
    const cookie = headers
      .getSetCookie()
      .map((line) => line.split(";")[0])
      .join("; ");
    return new Request(url, { headers: { cookie, "accept-language": "en" } });
  };

  /** Mirror bootstrap-admin's direct inserts: requirePasswordChange=true. */
  async function bootstrapStyleStaff(password = INITIAL_PASSWORD) {
    const email = uniqueEmail();
    const personId = first(
      await t.db
        .insert(persons)
        .values({
          name: "Bootstrap Admin",
          email,
          resume: { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name: "Bootstrap Admin" } },
        })
        .returning(),
    ).id;
    const staffUser = first(
      await t.db
        .insert(staffAuthUsers)
        .values({
          organizationId: organizationId,
          personId,
          name: "Bootstrap Admin",
          email,
          emailVerified: true,
          requirePasswordChange: true,
        })
        .returning(),
    );
    await t.db.insert(staffAuthAccounts).values({
      userId: staffUser.id,
      accountId: staffUser.id,
      providerId: "credential",
      password: await hashPassword(password),
    });
    return { email, password, authUserId: staffUser.id };
  }

  it("a bootstrap-created account is held at /org/onboarding until the change releases the gate", async () => {
    const { email, password, authUserId } = await bootstrapStyleStaff();
    const signedIn = await signInStaff(enRequest("http://localhost/org/signin"), {
      email,
      password,
    });
    expect(signedIn.ok).toBe(true);
    if (!signedIn.ok) return;

    // Any gated staff surface redirects to the onboarding page…
    const redirected = await requireStaffSession(requestWithCookies(signedIn.headers)).catch(
      (response: Response) => response,
    );
    expect(redirected).toBeInstanceOf(Response);
    if (redirected instanceof Response) {
      expect(redirected.status).toBe(302);
      expect(redirected.headers.get("location")).toBe("/org/onboarding?returnTo=%2Fjobs");
    }

    // …while the onboarding page itself (both skips — its loader's options)
    // resolves the session: no redirect loop.
    const onOnboardingPage = await requireStaffSession(requestWithCookies(signedIn.headers), {
      skipTwoFactorGate: true,
      skipPasswordChangeGate: true,
    });
    expect(onOnboardingPage.requirePasswordChange).toBe(true);

    // The change releases the gate: flag false, gated surfaces open.
    const changed = await changeStaffPassword(enRequestWithCookies(signedIn.headers), {
      currentPassword: password,
      newPassword: "a chosen new pass 9",
      confirmPassword: "a chosen new pass 9",
    });
    expect(changed.ok).toBe(true);
    if (!changed.ok) return;
    const [row] = await t.db.select().from(staffAuthUsers).where(eq(staffAuthUsers.id, authUserId));
    expect(row?.requirePasswordChange).toBe(false);
    const session = await requireStaffSession(requestWithCookies(changed.headers));
    expect(session.requirePasswordChange).toBe(false);
  });

  it("a failed change attempt does NOT release the gate — wrong current AND same-as-current alike", async () => {
    const { email, password, authUserId } = await bootstrapStyleStaff();
    const signedIn = await signInStaff(enRequest("http://localhost/org/signin"), {
      email,
      password,
    });
    expect(signedIn.ok).toBe(true);
    if (!signedIn.ok) return;
    const refused = await changeStaffPassword(enRequestWithCookies(signedIn.headers), {
      currentPassword: "not the initial 13",
      newPassword: "a chosen new pass 9",
      confirmPassword: "a chosen new pass 9",
    });
    expect(refused.ok).toBe(false);
    // Re-entering the terminal-printed initial password as the "new" one is
    // a no-op change that would release the gate — refused (review finding).
    const sameAsInitial = await changeStaffPassword(enRequestWithCookies(signedIn.headers), {
      currentPassword: password,
      newPassword: password,
      confirmPassword: password,
    });
    expect(sameAsInitial.ok).toBe(false);
    if (!sameAsInitial.ok) expect(sameAsInitial.error).toContain("the same as the current one");
    const [row] = await t.db.select().from(staffAuthUsers).where(eq(staffAuthUsers.id, authUserId));
    expect(row?.requirePasswordChange).toBe(true);
    await expect(requireStaffSession(requestWithCookies(signedIn.headers))).rejects.toMatchObject({
      status: 302,
    });
  });

  it("an invitation-accepted account is never forced (flag stays false)", async () => {
    const { email, password } = await invitedStaff();
    const [row] = await t.db.select().from(staffAuthUsers).where(eq(staffAuthUsers.email, email));
    expect(row?.requirePasswordChange).toBe(false);
    const signedIn = await signInStaff(enRequest("http://localhost/org/signin"), {
      email,
      password,
    });
    expect(signedIn.ok).toBe(true);
    if (!signedIn.ok) return;
    const session = await requireStaffSession(requestWithCookies(signedIn.headers));
    expect(session.requirePasswordChange).toBe(false);
  });

  it("keeps sign-out possible while the forced-change gate holds", async () => {
    const { email, password } = await bootstrapStyleStaff();
    const signedIn = await signInStaff(enRequest("http://localhost/org/signin"), {
      email,
      password,
    });
    expect(signedIn.ok).toBe(true);
    if (!signedIn.ok) return;
    // /org/signout never runs requireStaffSession — the helper works as-is.
    const headers = await signOutStaffHeaders(requestWithCookies(signedIn.headers));
    expect(headers.getSetCookie().length).toBeGreaterThan(0);
    expect(await getStaffSession(requestWithCookies(signedIn.headers))).toBeNull();
  });
});

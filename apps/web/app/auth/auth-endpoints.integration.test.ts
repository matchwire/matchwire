import { randomUUID } from "node:crypto";
import {
  candidateAuthAccounts,
  candidateAuthOauthClients,
  candidateAuthPasskeys,
  candidateAuthTwoFactors,
  candidateAuthUsers,
  closeDb,
  createStaffInvitation,
  getDb,
  organizations,
  persons,
  staffAuthAccounts,
  staffAuthOauthClients,
  staffAuthPasskeys,
  staffAuthTwoFactors,
  staffAuthUsers,
} from "@matchwire/db";
import { createTestDb, first, type TestDb, truncateAll } from "@matchwire/db/testing";
import { CANDIDATE_PROFILE_VERSION } from "@matchwire/schema";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { action as candidateAuthAction, loader as candidateAuthLoader } from "../routes/api-auth";
import { candidateClosedPaths, staffClosedPaths } from "./auth-endpoints.server";
import { signUpCandidate } from "./candidate-actions.server";
import { getCandidateAuth, makeCandidateAuth } from "./candidate.server";
import { NUL_CHARACTER_CODE } from "./realm-before-hook.server";
import { acceptInvitation } from "./staff-actions.server";
import { getStaffAuth, handleStaffAuthRequest } from "./staff.server";

/**
 * The closed endpoints and the realm's before-hook at the real-DB seam,
 * through each realm's own mount entry (ADR-0098): every closed row answers
 * 404 to a signed-in request with the right Origin, and writes nothing; a sign-up stores no name or image from the
 * request; and a NUL character is refused before the library reads it.
 */

type Realm = "candidate" | "staff";

const BASE = { candidate: "/api/auth", staff: "/api/org-auth" } as const;
const PASSWORD = "correct horse battery";
const SMTP = { MW_SMTP_URL: "smtp://localhost:1025", MW_SMTP_FROM: "auth@example.com" };

let t: TestDb;
let previousUrl: string | undefined;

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
});

const enRequest = (url: string) => new Request(url, { headers: { "accept-language": "en" } });

/** Each realm's mount entry, as the route hands a request to it. */
async function send(realm: Realm, request: Request): Promise<Response> {
  if (realm === "staff") return await handleStaffAuthRequest(request);
  const args = { request, params: {}, context: {} } as never;
  return await (request.method === "GET" ? candidateAuthLoader(args) : candidateAuthAction(args));
}

function request(realm: Realm, method: string, path: string, body: unknown, cookie?: string) {
  return new Request(`http://localhost${BASE[realm]}${path}`, {
    method,
    headers: {
      origin: "http://localhost",
      ...(method === "GET" ? {} : { "content-type": "application/json" }),
      ...(cookie === undefined ? {} : { cookie }),
    },
    ...(method === "GET" ? {} : { body: JSON.stringify(body) }),
  });
}

function post(realm: Realm, path: string, body: unknown, cookie?: string): Promise<Response> {
  return send(realm, request(realm, "POST", path, body, cookie));
}

async function account(realm: Realm): Promise<{ email: string; userId: string }> {
  const email = `auth-endpoints-${randomUUID()}@example.com`;
  if (realm === "candidate") {
    const signedUp = await signUpCandidate(enRequest("http://localhost/signin"), {
      email,
      password: PASSWORD,
    });
    expect(signedUp.ok).toBe(true);
    const user = first(
      await t.db.select().from(candidateAuthUsers).where(eq(candidateAuthUsers.email, email)),
    );
    return { email, userId: user.id };
  }
  const organizationId = first(
    await t.db
      .insert(organizations)
      .values({ name: "organization A", requireStaffTwoFactor: false })
      .returning(),
  ).id;
  const inviterId = first(
    await t.db
      .insert(persons)
      .values({
        name: "Inviter",
        email: `inviter-${randomUUID()}@example.com`,
        resume: { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name: "Inviter" } },
      })
      .returning(),
  ).id;
  const invitation = await createStaffInvitation(
    getDb(),
    { organizationId },
    { email, role: "member", invitedByPersonId: inviterId },
  );
  const accepted = await acceptInvitation(enRequest("http://localhost/org/invite"), {
    token: invitation.token,
    name: "Staff Member",
    password: PASSWORD,
  });
  expect(accepted.ok).toBe(true);
  const user = first(
    await t.db.select().from(staffAuthUsers).where(eq(staffAuthUsers.email, email)),
  );
  return { email, userId: user.id };
}

/** Password sign-in over HTTP — through the realm's before-hook. */
async function signInOverHttp(realm: Realm, email: string): Promise<string> {
  const response = await post(realm, "/sign-in/email", { email, password: PASSWORD });
  expect(response.status).toBe(200);
  const cookie = response.headers
    .getSetCookie()
    .map((line) => line.split(";")[0])
    .join("; ");
  expect(cookie).toContain("session_token=");
  return cookie;
}

const TABLES = {
  candidate: {
    users: candidateAuthUsers,
    accounts: candidateAuthAccounts,
    twoFactors: candidateAuthTwoFactors,
    clients: candidateAuthOauthClients,
    passkeys: candidateAuthPasskeys,
  },
  staff: {
    users: staffAuthUsers,
    accounts: staffAuthAccounts,
    twoFactors: staffAuthTwoFactors,
    clients: staffAuthOauthClients,
    passkeys: staffAuthPasskeys,
  },
} as const;

/** Everything a closed endpoint could have written for one account. */
async function stored(realm: Realm) {
  const { users, accounts, twoFactors, clients, passkeys } = TABLES[realm];
  return {
    users: (await t.db.select().from(users)).map((user) => ({
      name: user.name,
      image: user.image,
      twoFactorEnabled: user.twoFactorEnabled,
    })),
    passwords: (await t.db.select({ password: accounts.password }).from(accounts)).map(
      (row) => row.password,
    ),
    twoFactors: (await t.db.select().from(twoFactors)).length,
    clients: (await t.db.select().from(clients)).length,
    passkeys: (await t.db.select().from(passkeys)).length,
  };
}

interface TableEntry {
  path?: string;
  options?: { method?: string | string[] };
}

/** The first method the library's own table names for `path`, in this realm. */
function methodOf(realm: Realm, path: string): string | undefined {
  const auth = realm === "candidate" ? getCandidateAuth() : getStaffAuth();
  const table = Object.values(auth.api as unknown as Record<string, TableEntry>);
  const method = table.find((endpoint) => endpoint.path === path)?.options?.method;
  return Array.isArray(method) ? method[0] : method;
}

const CLOSED = { candidate: candidateClosedPaths(false), staff: staffClosedPaths() } as const;

/**
 * Bodies the four writing endpoints would act on if they were reached: an
 * account rename, a password change, a second-factor enrolment and an OAuth
 * client creation.
 */
const WRITES: Record<string, unknown> = {
  "/update-user": { name: "renamed from outside", image: "https://example.com/a.png" },
  "/change-password": {
    currentPassword: PASSWORD,
    newPassword: "another horse battery",
    revokeOtherSessions: false,
  },
  "/two-factor/enable": { password: PASSWORD, method: "otp" },
  "/oauth2/create-client": { redirect_uris: ["http://localhost/callback"], client_name: "x" },
};

describe.each(["candidate", "staff"] as const)("%s realm", (realm) => {
  it("every closed row answers 404 to a signed-in request, with the bare text", async () => {
    const { email } = await account(realm);
    const cookie = await signInOverHttp(realm, email);
    expect(CLOSED[realm].length).toBeGreaterThanOrEqual(50);
    const answers: [string, number, string][] = [];
    for (const path of CLOSED[realm]) {
      // A row the library does not serve has no method of its own.
      const method = methodOf(realm, path) ?? "POST";
      const response = await send(realm, request(realm, method, path, WRITES[path] ?? {}, cookie));
      answers.push([path, response.status, await response.text()]);
    }
    expect(answers).toEqual(CLOSED[realm].map((path) => [path, 404, "Not Found"]));
  });

  it("the closed rows answer 404 to a signed-out request as well", async () => {
    const answers: [string, number][] = [];
    for (const path of CLOSED[realm]) {
      const method = methodOf(realm, path) ?? "POST";
      const response = await send(realm, request(realm, method, path, {}));
      answers.push([path, response.status]);
    }
    expect(answers).toEqual(CLOSED[realm].map((path) => [path, 404]));
  });

  it("the four writing endpoints change no row", async () => {
    const { email } = await account(realm);
    const cookie = await signInOverHttp(realm, email);
    const before = await stored(realm);
    expect(before.users).toHaveLength(1);
    expect(before.passwords).toHaveLength(1);
    for (const [path, body] of Object.entries(WRITES)) {
      const response = await post(realm, path, body, cookie);
      expect([path, response.status]).toEqual([path, 404]);
      expect([path, await stored(realm)]).toEqual([path, before]);
    }
    // The password the account was created with still signs in.
    await signInOverHttp(realm, email);
  });

  it("a NUL character is refused with 400 before the library reads the request", async () => {
    const { email } = await account(realm);
    const cookie = await signInOverHttp(realm, email);
    const before = await stored(realm);
    const refused = [
      await post(realm, "/sign-in/email", { email: `a\u0000${email}`, password: PASSWORD }),
      await post(realm, "/oauth2/register", {
        redirect_uris: ["http://localhost/callback"],
        client_name: "client\u0000name",
      }),
      await post(
        realm,
        "/passkey/verify-registration",
        { response: { id: "credential", response: { transports: ["inter\u0000nal"] } } },
        cookie,
      ),
      await send(realm, request(realm, "GET", "/get-session?probe=a%00b", undefined, cookie)),
    ];
    for (const response of refused) {
      expect(response.status).toBe(400);
      expect(((await response.json()) as { code?: string }).code).toBe(NUL_CHARACTER_CODE);
    }
    // A path segment is not decoded on the way in, so none reaches a
    // statement from there: the library answers such a path itself.
    const inPath = await send(
      realm,
      request(realm, "GET", "/reset-password/a%00b?callbackURL=%2Freset-password", undefined),
    );
    expect(inPath.status).toBe(302);
    expect(await stored(realm)).toEqual(before);
    // The same requests without the character are not refused by that step.
    const registered = await post(realm, "/oauth2/register", {
      redirect_uris: ["http://localhost/callback"],
      client_name: "client name",
    });
    expect(registered.status).toBe(201);
    const session = await send(realm, request(realm, "GET", "/get-session", undefined, cookie));
    expect(session.status).toBe(200);
    expect(((await session.json()) as { user?: { email?: string } }).user?.email).toBe(email);
  });
});

describe.each([
  ["candidate", "/page-action/change-password"],
  ["candidate", "/page-action/reset-password"],
  ["candidate", "/page-action/send-verification-email"],
  ["candidate", "/page-action/request-password-reset"],
  ["staff", "/page-action/change-password"],
] as const)("%s realm, the endpoint that only counts %s", (realm, path) => {
  it("answers a request without a session with its fixed body and changes no row", async () => {
    const { email } = await account(realm);
    const before = await stored(realm);
    // Whatever the body holds, a password or a token, nothing is read from it.
    const response = await post(realm, path, {
      email,
      currentPassword: PASSWORD,
      newPassword: "another horse battery",
      token: "token",
    });
    expect([response.status, await response.json()]).toEqual([200, { counted: true }]);
    expect(response.headers.getSetCookie()).toEqual([]);
    expect(await stored(realm)).toEqual(before);
    // The password the account was created with still signs in.
    await signInOverHttp(realm, email);
  });
});

describe("the staff realm", () => {
  it("has no endpoint that counts a reset or a mail request", async () => {
    const answers: [string, number][] = [];
    for (const path of [
      "/page-action/reset-password",
      "/page-action/send-verification-email",
      "/page-action/request-password-reset",
    ]) {
      answers.push([path, (await post("staff", path, {})).status]);
    }
    expect(answers.map(([, status]) => status)).toEqual([404, 404, 404]);
  });
});

describe("a sign-up over HTTP", () => {
  const body = (email: string) => ({
    email,
    password: PASSWORD,
    name: "n".repeat(50_000),
    image: "https://example.com/a.png",
  });

  it("stores a candidate account with an empty name and no image", async () => {
    const email = `auth-endpoints-${randomUUID()}@example.com`;
    const response = await post("candidate", "/sign-up/email", body(email));
    expect(response.status).toBe(200);
    const users = await t.db.select().from(candidateAuthUsers);
    expect(users.map((user) => [user.email, user.name, user.image])).toEqual([[email, "", null]]);
  });

  it("stays refused in the staff realm, which is invitation-only", async () => {
    const email = `auth-endpoints-${randomUUID()}@example.com`;
    const response = await post("staff", "/sign-up/email", body(email));
    expect(response.status).toBe(400);
    expect(await t.db.select().from(staffAuthUsers)).toEqual([]);
  });
});

describe("the candidate realm with SMTP configured", () => {
  it("keeps every closed row closed, the mail endpoints included", async () => {
    const auth = makeCandidateAuth(getDb(), SMTP, async () => {});
    const closed = candidateClosedPaths(true);
    expect(closed).toEqual(
      expect.arrayContaining([
        "/request-password-reset",
        "/reset-password",
        "/send-verification-email",
      ]),
    );
    const answers: [string, number, string][] = [];
    for (const path of closed) {
      const method = methodOf("candidate", path) ?? "POST";
      const response = await auth.handler(request("candidate", method, path, {}));
      answers.push([path, response.status, await response.text()]);
    }
    expect(answers).toEqual(closed.map((path) => [path, 404, "Not Found"]));
  });
});

import { randomUUID } from "node:crypto";
import {
  candidateAuthPasskeys,
  candidateAuthUsers,
  closeDb,
  createStaffInvitation,
  getDb,
  organizations,
  persons,
  staffAuthPasskeys,
  staffAuthUsers,
} from "@matchwire/db";
import { createTestDb, first, type TestDb, truncateAll } from "@matchwire/db/testing";
import { CANDIDATE_PROFILE_VERSION } from "@matchwire/schema";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { action as candidateAuthAction, loader as candidateAuthLoader } from "../routes/api-auth";
import { deleteCandidatePasskey, signUpCandidate } from "./candidate-actions.server";
import { acceptInvitation, deleteStaffPasskey } from "./staff-actions.server";
import { handleStaffAuthRequest } from "./staff.server";

/**
 * The passkey name at the real-DB seam, through each realm's own mount
 * entry (ADR-0098): the rename endpoint answers like a path that does not
 * exist and writes nothing, in every spelling of its path; the request that
 * starts a registration names the account for the device by the person's
 * email address, whatever name arrived with it; and the realm's one
 * before-hook leaves the rest of the library working — password sign-in
 * over HTTP, and the product's own passkey delete behind the closed list
 * and delete endpoints. (Completing a registration needs an authenticator:
 * the e2e passkey walks own "a registration stores no name" and what the
 * authenticator saved.)
 */

type Realm = "candidate" | "staff";

const BASE = { candidate: "/api/auth", staff: "/api/org-auth" } as const;
const SETTINGS = { candidate: "/settings", staff: "/org/settings" } as const;
const PASSWORD = "correct horse battery";
const STORED_NAME = "MacBook Pro";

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

function post(realm: Realm, path: string, body: unknown, cookie?: string): Promise<Response> {
  return send(
    realm,
    new Request(`http://localhost${BASE[realm]}${path}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: "http://localhost",
        ...(cookie === undefined ? {} : { cookie }),
      },
      body: JSON.stringify(body),
    }),
  );
}

async function account(realm: Realm): Promise<{ email: string; userId: string }> {
  const email = `passkey-name-${randomUUID()}@example.com`;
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

const passkeys = (realm: Realm) =>
  realm === "candidate" ? candidateAuthPasskeys : staffAuthPasskeys;

async function storedPasskey(realm: Realm, userId: string): Promise<string> {
  return first(
    await t.db
      .insert(passkeys(realm))
      .values({
        userId,
        name: STORED_NAME,
        publicKey: "pk-placeholder",
        credentialID: randomUUID(),
        counter: 0,
        deviceType: "singleDevice",
        backedUp: false,
      })
      .returning(),
  ).id;
}

async function storedNames(realm: Realm): Promise<(string | null)[]> {
  const table = passkeys(realm);
  return (await t.db.select({ name: table.name }).from(table)).map((row) => row.name);
}

const RENAME_PATH = "/passkey/update-passkey";

/**
 * Other spellings a client could try. Whichever layer refuses each — the
 * list or the router — none reaches the endpoint.
 */
const RENAME_SPELLINGS = [
  "/passkey/update-passkey/",
  "//passkey/update-passkey",
  "/passkey//update-passkey",
  "/passkey/UPDATE-PASSKEY",
  "/passkey/update%2Dpasskey",
  "/passkey/update-passkey?x=1",
  "/passkey/update-passkey;x",
];

describe.each(["candidate", "staff"] as const)("%s realm", (realm) => {
  it("the rename endpoint answers 404 and writes nothing, in every spelling", async () => {
    const { email, userId } = await account(realm);
    const cookie = await signInOverHttp(realm, email);
    const id = await storedPasskey(realm, userId);

    // The library's own spelling is refused by the closed-path list, whose
    // answer is the bare text — not the library's "no such passkey".
    const closed = await post(realm, RENAME_PATH, { id, name: "renamed from outside" }, cookie);
    expect([closed.status, await closed.text()]).toEqual([404, "Not Found"]);
    expect(await storedNames(realm)).toEqual([STORED_NAME]);

    for (const path of RENAME_SPELLINGS) {
      const response = await post(realm, path, { id, name: "renamed from outside" }, cookie);
      expect([path, response.status]).toEqual([path, 404]);
      expect(await storedNames(realm)).toEqual([STORED_NAME]);
    }
  });

  it("the start of a registration names the account by the email address, with or without a name sent", async () => {
    const { email } = await account(realm);
    const cookie = await signInOverHttp(realm, email);

    for (const query of [
      "",
      "?name=named-from-outside",
      "?authenticatorAttachment=platform&name=named-from-outside",
    ]) {
      const response = await send(
        realm,
        new Request(`http://localhost${BASE[realm]}/passkey/generate-register-options${query}`, {
          headers: { cookie },
        }),
      );
      expect([query, response.status]).toEqual([query, 200]);
      const options = (await response.json()) as {
        user: { name: string; displayName: string };
        authenticatorSelection?: { authenticatorAttachment?: string };
      };
      expect([query, options.user.name, options.user.displayName]).toEqual([query, email, email]);
      // Every other argument still reaches the library.
      expect([query, options.authenticatorSelection?.authenticatorAttachment]).toEqual([
        query,
        query.includes("authenticatorAttachment") ? "platform" : undefined,
      ]);
    }
  });

  it("the product still deletes a passkey, server-side, behind the closed list and delete endpoints", async () => {
    const { email, userId } = await account(realm);
    const cookie = await signInOverHttp(realm, email);
    const id = await storedPasskey(realm, userId);

    // Over HTTP neither endpoint answers any more.
    const listed = await send(
      realm,
      new Request(`http://localhost${BASE[realm]}/passkey/list-user-passkeys`, {
        headers: { cookie },
      }),
    );
    expect(listed.status).toBe(404);
    const refused = await post(realm, "/passkey/delete-passkey", { id }, cookie);
    expect(refused.status).toBe(404);
    expect(await storedNames(realm)).toEqual([STORED_NAME]);

    // The settings page's own delete — the library's endpoint called as a
    // function — still removes the row.
    const settings = new Request(`http://localhost${SETTINGS[realm]}`, {
      method: "POST",
      headers: { cookie, origin: "http://localhost", "accept-language": "en" },
    });
    const deleted =
      realm === "candidate"
        ? await deleteCandidatePasskey(settings, { id })
        : await deleteStaffPasskey(settings, { id });
    expect(deleted).toEqual({ ok: true });
    expect(await storedNames(realm)).toEqual([]);
  });
});

import { randomUUID } from "node:crypto";
import {
  candidateAuthAccounts,
  candidateAuthPasskeys,
  candidateAuthSessions,
  candidateAuthUsers,
  closeDb,
} from "@matchwire/db";
import { createTestDb, first, type TestDb, truncateAll } from "@matchwire/db/testing";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { action as candidateAuthAction, loader as candidateAuthLoader } from "../routes/api-auth";
import { confirmCandidatePasskeyPassword, signUpCandidate } from "./candidate-actions.server";

/**
 * A candidate's passkey registration at the real-DB seam, through the
 * realm's own mount entry (docs/decisions/0273). Both registration endpoints
 * let a session through by when its person last proved who they are, never
 * by how old the session is: one verified an hour ago is refused with the
 * product's code and no row, one made two days ago but verified a moment ago
 * is let through, and the passkey section's password turns a refused session
 * into one that is let through. (Completing a registration needs an
 * authenticator: the e2e passkey walk owns a registration that stores a row.)
 */

const PASSWORD = "correct horse battery";
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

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

const enRequest = (url: string, cookie?: string) =>
  new Request(url, {
    headers: { "accept-language": "en", ...(cookie === undefined ? {} : { cookie }) },
  });

function cookieOf(headers: Headers): string {
  return headers
    .getSetCookie()
    .map((line) => line.split(";")[0])
    .join("; ");
}

/** The realm's mount entry, as the route hands a request to it. */
async function send(request: Request): Promise<Response> {
  const args = { request, params: {}, context: {} } as never;
  return await (request.method === "GET" ? candidateAuthLoader(args) : candidateAuthAction(args));
}

const startRegistration = (cookie: string) =>
  send(
    new Request("http://localhost/api/auth/passkey/generate-register-options", {
      headers: { cookie },
    }),
  );

const completeRegistration = (cookie: string, body: unknown) =>
  send(
    new Request("http://localhost/api/auth/passkey/verify-registration", {
      method: "POST",
      headers: { "content-type": "application/json", origin: "http://localhost", cookie },
      body: JSON.stringify(body),
    }),
  );

/** A credential that never came from an authenticator: whatever refuses it, no row is stored. */
const FORGED_REGISTRATION = {
  response: {
    id: "forged",
    rawId: "forged",
    type: "public-key",
    response: { clientDataJSON: "e30", attestationObject: "e30" },
    clientExtensionResults: {},
  },
};

/** A signed-in candidate holding a password: the one session its sign-up made. */
async function signedIn(): Promise<{ cookie: string; email: string }> {
  const email = `passkey-recent-${randomUUID()}@example.com`;
  const signedUp = await signUpCandidate(enRequest("http://localhost/signin"), {
    email,
    password: PASSWORD,
  });
  if (!signedUp.ok) throw new Error("candidate sign-up failed");
  return { cookie: cookieOf(signedUp.headers), email };
}

async function ageSessions(set: { createdAt?: Date; lastVerifiedAt?: Date }): Promise<void> {
  await t.db.update(candidateAuthSessions).set(set);
}

async function lastVerifiedAt(): Promise<Date | null> {
  return first(await t.db.select().from(candidateAuthSessions)).lastVerifiedAt;
}

async function storedPasskeys(): Promise<number> {
  return (await t.db.select().from(candidateAuthPasskeys)).length;
}

describe("candidate passkey registration follows the recent-verification rule", () => {
  it("a session verified an hour ago is refused at both endpoints with the product's code, and no row is stored", async () => {
    const { cookie } = await signedIn();
    await ageSessions({ lastVerifiedAt: new Date(Date.now() - HOUR_MS) });

    const started = await startRegistration(cookie);
    expect(started.status).toBe(403);
    expect(((await started.json()) as { code: string }).code).toBe("SESSION_NOT_RECENTLY_VERIFIED");

    const completed = await completeRegistration(cookie, FORGED_REGISTRATION);
    expect(completed.status).toBe(403);
    expect(((await completed.json()) as { code: string }).code).toBe(
      "SESSION_NOT_RECENTLY_VERIFIED",
    );
    expect(await storedPasskeys()).toBe(0);
  });

  it("a session made two days ago and verified a moment ago is let through: the age of the session no longer refuses", async () => {
    const { cookie } = await signedIn();
    await ageSessions({ createdAt: new Date(Date.now() - 2 * DAY_MS), lastVerifiedAt: new Date() });

    const started = await startRegistration(cookie);
    expect(started.status).toBe(200);
    expect(((await started.json()) as { challenge?: unknown }).challenge).toEqual(
      expect.any(String),
    );
  });

  it("a session with no last-verified time is refused", async () => {
    const { cookie } = await signedIn();
    await t.db.update(candidateAuthSessions).set({ lastVerifiedAt: null });
    expect((await startRegistration(cookie)).status).toBe(403);
  });

  it("with no session the library's own refusal stands", async () => {
    const response = await startRegistration("mw-cand.session_token=none");
    expect(response.status).toBe(401);
  });

  it("a NUL in the completion is still refused for the NUL first, whatever the session", async () => {
    const { cookie } = await signedIn();
    await ageSessions({ lastVerifiedAt: new Date(Date.now() - HOUR_MS) });
    const response = await completeRegistration(cookie, {
      ...FORGED_REGISTRATION,
      name: "a\u0000b",
    });
    expect(response.status).toBe(400);
    expect(((await response.json()) as { code: string }).code).toBe("NUL_CHARACTER_NOT_ALLOWED");
  });
});

describe("the passkey section's password", () => {
  async function personIdOf(email: string): Promise<string> {
    const user = first(
      await t.db.select().from(candidateAuthUsers).where(eq(candidateAuthUsers.email, email)),
    );
    if (user.personId === null) throw new Error("auth user without a person");
    return user.personId;
  }

  it("a person with no password has nothing to send: refused, and the time stays", async () => {
    const { cookie, email } = await signedIn();
    const aged = new Date(Date.now() - HOUR_MS);
    await ageSessions({ lastVerifiedAt: aged });
    const userId = first(
      await t.db.select().from(candidateAuthUsers).where(eq(candidateAuthUsers.email, email)),
    ).id;
    // The account an emailed link or a social sign-in leaves: no password.
    await t.db
      .delete(candidateAuthAccounts)
      .where(
        and(
          eq(candidateAuthAccounts.userId, userId),
          eq(candidateAuthAccounts.providerId, "credential"),
        ),
      );

    const result = await confirmCandidatePasskeyPassword(
      enRequest("http://localhost/api/settings-security", cookie),
      { password: PASSWORD, personId: await personIdOf(email) },
    );
    expect(result).toEqual({
      ok: false,
      status: 400,
      error: "There is a problem with your submission.",
    });
    expect((await lastVerifiedAt())?.getTime()).toBe(aged.getTime());
  });
});

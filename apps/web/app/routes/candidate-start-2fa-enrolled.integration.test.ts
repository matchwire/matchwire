import { randomUUID } from "node:crypto";
import {
  candidateAuthAccounts,
  candidateAuthSessions,
  candidateAuthTwoFactors,
  candidateAuthUsers,
  closeDb,
  organizations,
  persons,
} from "@matchwire/db";
import { createTestDb, first, type TestDb, truncateAll } from "@matchwire/db/testing";
import { eq } from "drizzle-orm";
import { RouterContextProvider } from "react-router";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  activateCandidateSmsTwoFactor,
  signUpCandidate,
  startCandidateSmsTwoFactor,
} from "../auth/candidate-actions.server";
import { i18nextMiddleware } from "../i18n/i18next.server";
import { forceCandidateSmsOtp, TEST_SMS_OTP_CODE } from "../testing/sms-two-factor";
import { action as settingsAction } from "./api-settings-security";
import { action as setupAction } from "./security-setup";

const PASSWORD = "correct horse battery";

let t: TestDb;
let previousDbUrl: string | undefined;

beforeAll(async () => {
  t = await createTestDb();
  previousDbUrl = process.env.DATABASE_URL;
  process.env.DATABASE_URL = t.url;
  vi.stubEnv("MW_SMS_PROVIDER", "log");
  vi.stubEnv("MW_SMS_DAILY_LIMIT_PER_PERSON", "1000");
  await closeDb();
});
afterAll(async () => {
  vi.unstubAllEnvs();
  await closeDb();
  if (previousDbUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = previousDbUrl;
  await t.drop();
});
beforeEach(async () => {
  await truncateAll(t.db);
  await t.db.insert(organizations).values({ name: "organization A" });
});

function cookieOf(headers: Headers): string {
  return headers
    .getSetCookie()
    .map((line) => line.split(";")[0])
    .join("; ");
}

const withCookie = (cookie: string) =>
  new Request("http://localhost/settings", {
    headers: { "accept-language": "en", cookie },
  });

/** A password holder with SMS two-factor on; the cookie is the session the activation made. */
async function enrolledCandidate(): Promise<string> {
  const email = `enrolled-${randomUUID()}@example.com`;
  const signedUp = await signUpCandidate(withCookie(""), {
    email,
    password: PASSWORD,
  });
  if (!signedUp.ok) throw new Error("candidate sign-up failed");
  const cookie = cookieOf(signedUp.headers);
  const user = first(
    await t.db.select().from(candidateAuthUsers).where(eq(candidateAuthUsers.email, email)),
  );
  await t.db
    .update(persons)
    .set({
      phone: "+819012345678",
      phoneContactUse: true,
    })
    .where(eq(persons.id, user.personId));
  const started = await startCandidateSmsTwoFactor(withCookie(cookie), {
    password: PASSWORD,
    personId: user.personId,
  });
  if (!started.ok) throw new Error("enrollment start refused");
  await forceCandidateSmsOtp(t.db);
  const activated = await activateCandidateSmsTwoFactor(withCookie(cookie), {
    code: TEST_SMS_OTP_CODE,
    personId: user.personId,
  });
  if (!activated.ok) throw new Error(`activation refused: ${activated.error}`);
  return cookieOf(activated.headers);
}

type RouteAction = (args: never) => Promise<unknown>;

/** POST `start-2fa` to one entrance; the answer's status, or undefined for a throw. */
async function postStart(
  action: RouteAction,
  url: string,
  cookie: string,
  password?: string,
): Promise<number | undefined> {
  const form = new FormData();
  form.set("intent", "start-2fa");
  if (password !== undefined) form.set("password", password);
  const request = new Request(url, {
    method: "POST",
    body: form,
    headers: { "accept-language": "en", cookie },
  });
  const context = new RouterContextProvider();
  let status: number | undefined;
  await i18nextMiddleware({ request, context, params: {} } as never, async () => {
    try {
      const result = (await action({ request, context, params: {} } as never)) as {
        init?: { status?: number };
      };
      status = result.init?.status;
    } catch (error) {
      if (!(error instanceof Response)) throw error;
    }
    return new Response(null);
  });
  return status;
}

const ENTRANCES = [
  ["settings endpoint", settingsAction as RouteAction, "http://localhost/api/settings-security"],
  ["/security-setup endpoint", setupAction as RouteAction, "http://localhost/security-setup"],
] as const;

const SENDS = [
  ["password holder submitting without a password", true, undefined],
  ["password holder supplying the correct password", true, PASSWORD],
  ["user without a password", false, undefined],
] as const;

describe("rejects start-2fa for enrolled candidates without recreating enrollment even after sign-in", () => {
  it.each(
    ENTRANCES.flatMap(([entrance, action, url]) =>
      SENDS.filter(
        ([, , password]) => entrance === "settings endpoint" || password !== undefined,
      ).map(
        ([send, holdsPassword, password]) =>
          [`${entrance} — ${send}`, action, url, holdsPassword, password] as const,
      ),
    ),
  )("%s", async (_name, action, url, holdsPassword, password) => {
    const cookie = await enrolledCandidate();
    if (!holdsPassword) {
      // A person who signed up through an emailed link or a social sign-in.
      await t.db.update(candidateAuthAccounts).set({ password: null });
    }
    // Verified this instant: nothing about the session's age stands in the way.
    await t.db.update(candidateAuthSessions).set({ lastVerifiedAt: new Date() });
    const before = await t.db.select().from(candidateAuthTwoFactors);
    expect(before).toHaveLength(1);
    expect(first(await t.db.select().from(candidateAuthUsers)).twoFactorEnabled).toBe(true);

    expect(await postStart(action, url, cookie, password)).toBe(400);

    // The same row: same id, same secret, same sealed backup codes.
    expect(await t.db.select().from(candidateAuthTwoFactors)).toEqual(before);
    expect(first(await t.db.select().from(candidateAuthUsers)).twoFactorEnabled).toBe(true);
  });
});

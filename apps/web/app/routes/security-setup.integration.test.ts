import { observeAuth } from "../testing/auth-attempts";
import { randomUUID } from "node:crypto";
import {
  candidateAuthSessions,
  candidateAuthTwoFactors,
  candidateAuthUsers,
  closeDb,
  organizations,
  persons,
} from "@matchwire/db";
import { createTestDb, type TestDb, truncateAll } from "@matchwire/db/testing";
import { eq } from "drizzle-orm";
import { RouterContextProvider } from "react-router";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  type MockInstance,
  vi,
} from "vitest";
import { signUpCandidate } from "../auth/candidate-actions.server";
import { i18nextMiddleware } from "../i18n/i18next.server";
import { action, loader } from "./security-setup";

let t: TestDb;
let previousDbUrl: string | undefined;
let info: MockInstance<typeof console.info>;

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
  info = vi.spyOn(console, "info").mockImplementation(() => {});
});
afterEach(() => {
  info.mockRestore();
});

/** The 6-digit code carried by the LAST logged SMS (body, not destination). */
function lastSmsCode(): string {
  const line = info.mock.calls
    .map((args) => String(args[0] ?? ""))
    .filter((entry) => entry.startsWith("sms:log"))
    .at(-1);
  const code = line?.match(/body=".*?(\d{6})/)?.[1];
  if (code === undefined) throw new Error(`no code in sms log: ${String(line)}`);
  return code;
}

const jaHeaders = (cookie?: string): HeadersInit => ({
  "accept-language": "en",
  ...(cookie === undefined ? {} : { cookie }),
});

function cookieOf(headers: Headers): string {
  return headers
    .getSetCookie()
    .map((line) => line.split(";")[0])
    .join("; ");
}

async function candidateSession(): Promise<{ cookie: string; personId: string; email: string }> {
  const email = `cand-${randomUUID()}@example.com`;
  const result = await signUpCandidate(
    new Request("http://localhost/signin", { headers: jaHeaders() }),
    { email, password: "correct horse battery" },
  );
  if (!result.ok) throw new Error("candidate sign-up failed");
  const [person] = await t.db
    .select({ id: persons.id })
    .from(persons)
    .where(eq(persons.email, email));
  if (person === undefined) throw new Error("person missing after sign-up");
  return { cookie: cookieOf(result.headers), personId: person.id, email };
}

type Middleware = Parameters<typeof loader>[0];

async function runLoader(
  cookie?: string,
  search = "",
): Promise<{ result?: unknown; thrown?: Response }> {
  const request = new Request(`http://localhost/security-setup${search}`, {
    headers: jaHeaders(cookie),
  });
  const context = new RouterContextProvider();
  const out: { result?: unknown; thrown?: Response } = {};
  await i18nextMiddleware({ request, context, params: {} } as never, async () => {
    try {
      out.result = await loader({ request, context, params: {} } as unknown as Middleware);
    } catch (error) {
      if (error instanceof Response) out.thrown = error;
      else throw error;
    }
    return new Response(null);
  });
  return out;
}

async function runAction(
  cookie: string,
  fields: Record<string, string>,
): Promise<{ result?: unknown; thrown?: Response }> {
  const form = new FormData();
  for (const [key, value] of Object.entries(fields)) form.set(key, value);
  const request = new Request("http://localhost/security-setup", {
    method: "POST",
    body: form,
    headers: jaHeaders(cookie),
  });
  const context = new RouterContextProvider();
  const out: { result?: unknown; thrown?: Response } = {};
  await i18nextMiddleware({ request, context, params: {} } as never, async () => {
    try {
      out.result = await action({ request, context, params: {} } as unknown as Middleware);
    } catch (error) {
      if (error instanceof Response) out.thrown = error;
      else throw error;
    }
    return new Response(null);
  });
  return out;
}

/**
 * A page send without JavaScript, as React Router serves it: the action, then
 * the loader in the SAME request — same context, and a request that still
 * carries only the cookies the browser sent. A name given an array is sent
 * once per value, the way the six code boxes send `code`.
 */
async function runPageSend(
  cookie: string,
  fields: Record<string, string | string[]>,
): Promise<{ result?: unknown; landed?: unknown; thrown?: Response }> {
  const form = new FormData();
  for (const [key, value] of Object.entries(fields)) {
    for (const each of typeof value === "string" ? [value] : value) form.append(key, each);
  }
  const url = "http://localhost/security-setup";
  const request = new Request(url, { method: "POST", body: form, headers: jaHeaders(cookie) });
  const context = new RouterContextProvider();
  const out: { result?: unknown; landed?: unknown; thrown?: Response } = {};
  await i18nextMiddleware({ request, context, params: {} } as never, async () => {
    out.result = await action({ request, context, params: {} } as unknown as Middleware);
    const loaderRequest = new Request(url, { headers: request.headers });
    try {
      out.landed = await loader({
        request: loaderRequest,
        context,
        params: {},
      } as unknown as Middleware);
    } catch (error) {
      if (error instanceof Response) out.thrown = error;
      else throw error;
    }
    return new Response(null);
  });
  return out;
}

const statusOf = (result: unknown): number | undefined =>
  (result as { init?: { status?: number } }).init?.status;
const dataOf = (result: unknown): Record<string, unknown> =>
  ((result as { data?: Record<string, unknown> }).data ?? {}) as Record<string, unknown>;
const headersOf = (result: unknown): Headers =>
  new Headers((result as { init?: { headers?: HeadersInit } }).init?.headers);

describe("/security-setup loader", () => {
  it("redirects unauthenticated users to /signin with returnTo", async () => {
    const { thrown } = await runLoader();
    expect(thrown?.status).toBe(302);
    expect(thrown?.headers.get("location")).toContain("/signin");
    expect(thrown?.headers.get("location")).toContain("returnTo=%2Fsecurity-setup");
  });

  it("shows setup with home (/) as the next step for candidates before onboarding with 2FA off and SMS configured", async () => {
    const { cookie, email } = await candidateSession();
    const { result } = await runLoader(cookie);
    expect(result).toEqual({
      metaTitle: "Account setup — matchwire",
      email,
      hasCredential: true,
      twoFactorStartAsksPassword: false,
      allowedCountries: [{ alpha2: "JP", callingCode: "81" }],
      enrollment: null,
      next: "/",
    });
  });

  it("uses returnTo as the destination, falls back to / for invalid or self paths and unwraps only one nested setup destination", async () => {
    const { cookie } = await candidateSession();
    const at = (search: string) => runLoader(cookie, search);
    expect(((await at("?returnTo=%2Fsearch%2Fx")).result as { next: string }).next).toBe(
      "/search/x",
    );
    // The sheet's own path arriving as returnTo (the gate attached it before
    // the consent) unwraps one level to the destination it carried.
    expect(
      (
        (await at("?returnTo=%2Fsecurity-setup%3FreturnTo%3D%252Fsearch%252Fx")).result as {
          next: string;
        }
      ).next,
    ).toBe("/search/x");
    // The route matches case-insensitively and with a trailing slash; the
    // self check does too, so no spelling of the sheet draws it twice.
    expect(
      (
        (await at("?returnTo=%2FSecurity-Setup%2F%3FreturnTo%3D%252Fsearch%252Fx")).result as {
          next: string;
        }
      ).next,
    ).toBe("/search/x");
    // An inner /profile is a CARRIED destination (the gate attached it), not
    // the default: it unwraps to itself.
    expect(
      (
        (await at("?returnTo=%2Fsecurity-setup%3FreturnTo%3D%252Fprofile")).result as {
          next: string;
        }
      ).next,
    ).toBe("/profile");
    for (const refused of [
      "?returnTo=%2Forg%2Fjobs",
      "?returnTo=%2Fsecurity-setup",
      "?returnTo=%2FSecurity-Setup%2F",
      "?returnTo=%2Fsecurity-setup%3FreturnTo%3D%252Fsecurity-setup",
      "?returnTo=%2Fsecurity-setup%3FreturnTo%3D%252Forg%252Fjobs",
      "",
    ]) {
      expect(((await at(refused)).result as { next: string }).next, refused).toBe("/");
    }
  });

  it("after onboarding redirects to returnTo ?? / to preserve deep links and show setup only after initial consent", async () => {
    const { cookie, personId } = await candidateSession();
    await t.db.update(persons).set({ onboardedAt: new Date() }).where(eq(persons.id, personId));
    const { thrown } = await runLoader(cookie);
    expect(thrown?.status).toBe(302);
    expect(thrown?.headers.get("location")).toBe("/");
    const deep = await runLoader(cookie, "?returnTo=%2Fsearch%2Fx");
    expect(deep.thrown?.headers.get("location")).toBe("/search/x");
  });

  it("redirects to returnTo ?? / when 2FA is already enabled", async () => {
    const { cookie } = await candidateSession();
    await t.db.update(candidateAuthUsers).set({ twoFactorEnabled: true });
    const { thrown } = await runLoader(cookie);
    expect(thrown?.status).toBe(302);
    expect(thrown?.headers.get("location")).toBe("/");
  });

  it("redirects to returnTo ?? / without exposing setup when SMS is unconfigured (SMS fallback)", async () => {
    const { cookie } = await candidateSession();
    const { calls, starts } = await observeAuth();
    vi.stubEnv("MW_SMS_PROVIDER", "");
    try {
      const { thrown } = await runLoader(cookie);
      expect(thrown?.status).toBe(302);
      expect(thrown?.headers.get("location")).toBe("/");
      const deep = await runLoader(cookie, "?returnTo=%2Fsearch%2Fx");
      expect(deep.thrown?.headers.get("location")).toBe("/search/x");
      expect(starts).toEqual([]);
      expect(calls).toEqual([]);
    } finally {
      vi.stubEnv("MW_SMS_PROVIDER", "log");
    }
  });

  it("reloading the code step resumes server-derived enrollment", async () => {
    const { cookie } = await candidateSession();
    await runAction(cookie, { intent: "start-2fa", password: "correct horse battery" });
    await runAction(cookie, {
      intent: "start-2fa-phone",
      countryCode: "81",
      phoneNumber: "9012345678",
      contactUse: "on",
    });
    const { result } = await runLoader(cookie);
    const enrollment = (result as { enrollment: { stage: string; sentTo: string } | null })
      .enrollment;
    expect(enrollment?.stage).toBe("code");
    expect(enrollment?.sentTo).toBe("+819012345678");
  });
});

describe("/security-setup action reuses the settings enrollment actions", () => {
  it("start-2fa opens input, start-2fa-phone with the switch on opens code and activate-2fa returns activated with one-time codes, a rotated cookie and updated persons", async () => {
    const { cookie, personId } = await candidateSession();
    const { calls, starts } = await observeAuth();
    const started = await runAction(cookie, {
      intent: "start-2fa",
      password: "correct horse battery",
    });
    expect(dataOf(started.result).twoFactorStage).toBe("input");

    const sent = await runAction(cookie, {
      intent: "start-2fa-phone",
      countryCode: "81",
      phoneNumber: "9012345678",
      contactUse: "on",
    });
    const sentData = dataOf(sent.result) as { twoFactorStage?: string; sentTo?: string };
    expect(sentData.twoFactorStage).toBe("code");
    expect(sentData.sentTo).toBe("+819012345678");

    const activated = await runAction(cookie, { intent: "activate-2fa", code: lastSmsCode() });
    expect(dataOf(activated.result).activated).toBe(true);
    expect(dataOf(activated.result).backupCodes).toHaveLength(10);
    // Activation rotates the session — the new cookie must ride the response.
    const rotated = headersOf(activated.result).getSetCookie();
    expect(rotated.some((line) => line.startsWith("mw-cand.session_token="))).toBe(true);
    // D-012: the switch was ON — the number is born a contact too.
    const [person] = await t.db.select().from(persons).where(eq(persons.id, personId));
    expect(person?.phone).toBe("+819012345678");
    expect(person?.phoneContactUse).toBe(true);
    const [user] = await t.db.select().from(candidateAuthUsers);
    expect(user?.twoFactorEnabled).toBe(true);
    expect(calls).toEqual([]);
    expect(starts).toEqual([]);
  });

  it("an incorrect start-2fa password returns a typed 400 with an inline error and no step", async () => {
    const { cookie } = await candidateSession();
    const refused = await runAction(cookie, {
      intent: "start-2fa",
      password: "wrong password entirely",
    });
    expect(statusOf(refused.result)).toBe(400);
    expect(typeof dataOf(refused.result).error).toBe("string");
    expect("twoFactorStage" in dataOf(refused.result)).toBe(false);
  });

  it("rejected start-2fa-phone returns the error with the input step for correcting the number", async () => {
    const { cookie } = await candidateSession();
    await runAction(cookie, { intent: "start-2fa", password: "correct horse battery" });
    const refused = await runAction(cookie, {
      intent: "start-2fa-phone",
      countryCode: "81",
      phoneNumber: "abc",
      contactUse: "on",
    });
    expect(statusOf(refused.result)).toBeGreaterThanOrEqual(400);
    expect(typeof dataOf(refused.result).error).toBe("string");
    expect(dataOf(refused.result).twoFactorStage).toBe("input");
  });

  it("rejects raw start-2fa POSTs with 400 when SMS is unconfigured and setup is unavailable", async () => {
    const { cookie } = await candidateSession();
    vi.stubEnv("MW_SMS_PROVIDER", "");
    try {
      const refused = await runAction(cookie, {
        intent: "start-2fa",
        password: "correct horse battery",
      });
      expect(statusOf(refused.result)).toBe(400);
    } finally {
      vi.stubEnv("MW_SMS_PROVIDER", "log");
    }
  });

  it("resend-2fa-code in the input flow returns the code step with a new expiry", async () => {
    const { cookie } = await candidateSession();
    await runAction(cookie, { intent: "start-2fa", password: "correct horse battery" });
    await runAction(cookie, {
      intent: "start-2fa-phone",
      countryCode: "81",
      phoneNumber: "9012345678",
      contactUse: "on",
    });
    const before = lastSmsCode();
    const resent = await runAction(cookie, { intent: "resend-2fa-code" });
    expect(dataOf(resent.result).twoFactorStage).toBe("code");
    expect(lastSmsCode()).not.toBe(before);
  });

  it("accepts only four enrollment actions and returns 400 for other settings intents and unknown intents", async () => {
    const { cookie } = await candidateSession();
    for (const intent of ["change-password", "disable-2fa", "delete-passkey", "erase"]) {
      const refused = await runAction(cookie, { intent });
      expect(statusOf(refused.result), intent).toBe(400);
    }
  });
});

describe("/security-setup activate-2fa page submission without JavaScript", () => {
  async function codeStage(): Promise<{ cookie: string; personId: string; email: string }> {
    const session = await candidateSession();
    await runAction(session.cookie, { intent: "start-2fa" });
    await runAction(session.cookie, {
      intent: "start-2fa-phone",
      countryCode: "81",
      phoneNumber: "9012345678",
    });
    return session;
  }

  it("joins six code values, loads completion with the new session in the same request and treats a missing contact field as an authentication-only number", async () => {
    const { cookie, personId, email } = await codeStage();
    const sent = await runPageSend(cookie, {
      intent: "activate-2fa",
      code: lastSmsCode().split(""),
    });
    expect(dataOf(sent.result).activated).toBe(true);
    expect(dataOf(sent.result).backupCodes).toHaveLength(10);
    expect(sent.thrown).toBeUndefined();
    expect(sent.landed).toMatchObject({ email, next: "/", enrollment: null });
    // The switch sent nothing while off: the number is born auth-only (D-014).
    const [person] = await t.db.select().from(persons).where(eq(persons.id, personId));
    expect(person?.phoneContactUse).toBe(false);

    // The cookies the browser sent alone name the replaced session.
    const stale = await runLoader(cookie);
    expect(stale.thrown?.headers.get("location")).toContain("/signin");
    // A reload with the new session steps aside, the show-once codes gone.
    const reloaded = await runLoader(cookieOf(headersOf(sent.result)));
    expect(reloaded.thrown?.status).toBe(302);
    expect(reloaded.thrown?.headers.get("location")).toBe("/");
  });

  it("after rejected activation the loader still redirects users with 2FA already enabled", async () => {
    const { cookie } = await codeStage();
    const activated = await runAction(cookie, { intent: "activate-2fa", code: lastSmsCode() });
    const rotated = cookieOf(headersOf(activated.result));
    const refused = await runPageSend(rotated, {
      intent: "activate-2fa",
      code: "000000".split(""),
    });
    expect(statusOf(refused.result)).toBeGreaterThanOrEqual(400);
    expect(refused.thrown?.status).toBe(302);
    expect(refused.thrown?.headers.get("location")).toBe("/");
  });
});

describe("/security-setup start-2fa prompts for a password based on authentication recency", () => {
  it("skips the password after recent sign-in and advances to phone input", async () => {
    const { cookie } = await candidateSession();
    const { result } = await runLoader(cookie);
    expect((result as { twoFactorStartAsksPassword: boolean }).twoFactorStartAsksPassword).toBe(
      false,
    );
    const started = await runAction(cookie, { intent: "start-2fa" });
    expect(dataOf(started.result).twoFactorStage).toBe("input");
    expect(await t.db.select().from(candidateAuthTwoFactors)).toHaveLength(1);
  });

  it.each([
    [
      "form without the field",
      {},
      "Some time has passed. Enter your current password to continue.",
    ],
    ["form with a blank field", { password: "" }, "Enter your password."],
  ])(
    "requires a password after one hour and rejects empty start-2fa without writing a row for %s",
    async (_form, fields, sentence) => {
      const { cookie } = await candidateSession();
      await t.db
        .update(candidateAuthSessions)
        .set({ lastVerifiedAt: new Date(Date.now() - 60 * 60 * 1000) });
      const { result } = await runLoader(cookie);
      expect((result as { twoFactorStartAsksPassword: boolean }).twoFactorStartAsksPassword).toBe(
        true,
      );
      const refused = await runAction(cookie, { intent: "start-2fa", ...fields });
      expect(statusOf(refused.result)).toBe(400);
      expect(dataOf(refused.result)).toEqual({ error: sentence, field: "password" });
      expect(await t.db.select().from(candidateAuthTwoFactors)).toHaveLength(0);
    },
  );
});

import { randomUUID } from "node:crypto";
import {
  candidateAuthAccounts,
  candidateAuthUsers,
  candidateAuthVerifications,
  closeDb,
  organizations,
  persons,
  phoneVerificationRequests,
} from "@matchwire/db";
import { createTestDb, type TestDb, truncateAll } from "@matchwire/db/testing";
import { and, eq, like } from "drizzle-orm";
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
import {
  CANDIDATE_SMS_ENROLL_START_PASS_PREFIX,
  signInCandidate,
  signUpCandidate,
} from "../auth/candidate-actions.server";
import { i18nextMiddleware } from "../i18n/i18next.server";
import enCommon from "../locales/en/common.json";
import { action as accountAction } from "./api-settings-account";
import * as settingsRoute from "./api-settings-security";
import * as setupRoute from "./security-setup";
import * as signinRoute from "./signin";

/**
 * The steps after the start of SMS registration — the number, a resend, the
 * activation — answer only the session that passed the start, for thirty
 * minutes from it (docs/decisions/0273, decision 9). Both doors that take
 * those steps, the onboarding sheet and the settings security wire, run the
 * first four cases. Both call the same candidate actions, so the last three
 * cases run on the settings wire alone. A refused step sends nothing, writes
 * nothing and answers 403 with the start face's stage.
 */

let t: TestDb;
let previousDbUrl: string | undefined;
let info: MockInstance<typeof console.info>;

const PASSWORD = "correct horse battery";
const REFUSAL = enCommon.error.invalidSubmission;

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

const smsLines = (): string[] =>
  info.mock.calls.map((args) => String(args[0] ?? "")).filter((line) => line.startsWith("sms:log"));

/** The 6-digit code carried by the LAST logged SMS (body, not destination). */
function lastSmsCode(): string {
  const code = smsLines()
    .at(-1)
    ?.match(/body=".*?(\d{6})/)?.[1];
  if (code === undefined) throw new Error("no code in the sms log");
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

/** A password candidate signed up; `cookie` is the sign-up session. */
async function candidate(): Promise<{ cookie: string; personId: string; email: string }> {
  const email = `cand-${randomUUID()}@example.com`;
  const result = await signUpCandidate(
    new Request("http://localhost/signin", { headers: jaHeaders() }),
    { email, password: PASSWORD },
  );
  if (!result.ok) throw new Error("candidate sign-up failed");
  const [person] = await t.db
    .select({ id: persons.id })
    .from(persons)
    .where(eq(persons.email, email));
  if (person === undefined) throw new Error("person missing after sign-up");
  return { cookie: cookieOf(result.headers), personId: person.id, email };
}

/** Another session of the same person: a second sign-in. */
async function anotherSession(email: string): Promise<string> {
  await t.db
    .update(candidateAuthUsers)
    .set({ emailVerified: true })
    .where(eq(candidateAuthUsers.email, email));
  const signedIn = await signInCandidate(
    new Request("http://localhost/signin", { headers: jaHeaders() }),
    { email, password: PASSWORD },
  );
  if (!signedIn.ok) throw new Error(`second sign-in refused: ${signedIn.error}`);
  return cookieOf(signedIn.headers);
}

async function registerNumber(personId: string): Promise<void> {
  await t.db
    .update(persons)
    .set({ phone: "+819012345678", phoneContactUse: true })
    .where(eq(persons.id, personId));
}

type Run = { result?: unknown; thrown?: Response };
type RouteModule = { action: unknown; loader: unknown };

function runner(route: RouteModule, path: string) {
  async function run(kind: "action" | "loader", request: Request): Promise<Run> {
    const context = new RouterContextProvider();
    const out: Run = {};
    const handler = route[kind] as (args: unknown) => Promise<unknown>;
    await i18nextMiddleware({ request, context, params: {} } as never, async () => {
      try {
        out.result = await handler({ request, context, params: {} });
      } catch (error) {
        if (error instanceof Response) out.thrown = error;
        else throw error;
      }
      return new Response(null);
    });
    return out;
  }
  return {
    action: (cookie: string, fields: Record<string, string>) => {
      const form = new FormData();
      for (const [key, value] of Object.entries(fields)) form.set(key, value);
      return run(
        "action",
        new Request(`http://localhost${path}`, {
          method: "POST",
          body: form,
          headers: jaHeaders(cookie),
        }),
      );
    },
    loader: (cookie: string) =>
      run("loader", new Request(`http://localhost${path}`, { headers: jaHeaders(cookie) })),
  };
}

async function runAccountAction(cookie: string, fields: Record<string, string>): Promise<Run> {
  return await runner(
    { action: accountAction, loader: accountAction },
    "/api/settings-account",
  ).action(cookie, fields);
}

const statusOf = (run: Run): number | undefined =>
  (run.result as { init?: { status?: number } }).init?.status;
const dataOf = (run: Run): Record<string, unknown> =>
  ((run.result as { data?: Record<string, unknown> }).data ?? {}) as Record<string, unknown>;
const headersOf = (run: Run): Headers =>
  new Headers((run.result as { init?: { headers?: HeadersInit } }).init?.headers);

const PHONE = { intent: "start-2fa-phone", countryCode: "81", phoneNumber: "9012345678" };

function expectNotStarted(run: Run, step: string): void {
  expect(statusOf(run), step).toBe(403);
  expect(dataOf(run), step).toEqual({ error: REFUSAL, twoFactorStage: "start" });
}

async function twoFactorEnabled(personId: string): Promise<boolean> {
  const [user] = await t.db
    .select({ on: candidateAuthUsers.twoFactorEnabled })
    .from(candidateAuthUsers)
    .where(eq(candidateAuthUsers.personId, personId));
  return user?.on === true;
}

async function pendingRequests(personId: string) {
  return await t.db
    .select()
    .from(phoneVerificationRequests)
    .where(eq(phoneVerificationRequests.personId, personId));
}

async function expireStartPasses(): Promise<void> {
  await t.db
    .update(candidateAuthVerifications)
    .set({ expiresAt: new Date(Date.now() - 1000) })
    .where(
      like(candidateAuthVerifications.identifier, `${CANDIDATE_SMS_ENROLL_START_PASS_PREFIX}%`),
    );
}

describe.each([
  ["/security-setup", setupRoute as RouteModule],
  ["/api/settings-security", settingsRoute as RouteModule],
])("%s: the steps after the start answer only the session that passed it", (path, route) => {
  const door = runner(route, path);
  const start = (cookie: string, password: string | null = PASSWORD) =>
    door.action(cookie, { intent: "start-2fa", ...(password === null ? {} : { password }) });

  it("a session that never started: the number, both resends and both activations are refused, nothing sent or written", async () => {
    const { cookie, personId } = await candidate();
    const sms = smsLines().length;
    expectNotStarted(await door.action(cookie, PHONE), "number");
    expect(await pendingRequests(personId)).toHaveLength(0);

    // Registered-number lane: a number on file and no pending request.
    await registerNumber(personId);
    expectNotStarted(
      await door.action(cookie, { intent: "resend-2fa-code" }),
      "resend (registered)",
    );
    expectNotStarted(
      await door.action(cookie, { intent: "activate-2fa", code: "123456" }),
      "activate (registered)",
    );
    expect(smsLines()).toHaveLength(sms);
    expect(await twoFactorEnabled(personId)).toBe(false);
    expect((await door.loader(cookie)).result).toMatchObject(
      path === "/security-setup" ? { enrollment: null } : { sms: { enrollment: null } },
    );
  });

  it("a pending request opened from the account tab: the input-lane resend and activation are refused and the code stays unconsumed", async () => {
    const { cookie, personId } = await candidate();
    const opened = await runAccountAction(cookie, {
      _action: "phone-start",
      countryCode: "81",
      phoneNumber: "9012345678",
    });
    expect((opened.result as { ok?: boolean }).ok).toBe(true);
    const code = lastSmsCode();
    const sms = smsLines().length;
    const [before] = await pendingRequests(personId);

    expectNotStarted(await door.action(cookie, { intent: "resend-2fa-code" }), "resend (input)");
    expectNotStarted(
      await door.action(cookie, { intent: "activate-2fa", code }),
      "activate (input)",
    );
    expect(smsLines()).toHaveLength(sms);
    expect(await pendingRequests(personId)).toEqual([before]);
    const [person] = await t.db.select().from(persons).where(eq(persons.id, personId));
    expect(person?.phone).toBeNull();
    expect(await twoFactorEnabled(personId)).toBe(false);

    // The account tab's own verify still takes the code: nothing consumed it.
    const verified = await runAccountAction(cookie, { _action: "phone-verify", code });
    expect((verified.result as { ok?: boolean }).ok).toBe(true);
    expect(await twoFactorEnabled(personId)).toBe(false);
  });

  it("a pass older than thirty minutes: the three steps are refused and a reload shows the start face", async () => {
    const { cookie, personId } = await candidate();
    await start(cookie);
    expect(dataOf(await door.action(cookie, PHONE)).twoFactorStage).toBe("code");
    const code = lastSmsCode();
    await expireStartPasses();
    expect((await door.loader(cookie)).result).toMatchObject(
      path === "/security-setup" ? { enrollment: null } : { sms: { enrollment: null } },
    );
    const sms = smsLines().length;
    expectNotStarted(await door.action(cookie, PHONE), "number");
    expectNotStarted(await door.action(cookie, { intent: "resend-2fa-code" }), "resend");
    expectNotStarted(await door.action(cookie, { intent: "activate-2fa", code }), "activate");
    expect(smsLines()).toHaveLength(sms);
    expect(await twoFactorEnabled(personId)).toBe(false);

    // Starting again opens the steps again.
    expect(dataOf(await start(cookie)).twoFactorStage).toBe("input");
    expect(dataOf(await door.action(cookie, PHONE)).twoFactorStage).toBe("code");
    expect(
      dataOf(await door.action(cookie, { intent: "activate-2fa", code: lastSmsCode() })),
    ).toMatchObject({ activated: true });
  });

  it("starting again: the same session goes on; a start from another session ends this session's pass", async () => {
    const { cookie: first, email, personId } = await candidate();
    await registerNumber(personId);
    expect(dataOf(await start(first)).twoFactorStage).toBe("code");
    expect(dataOf(await start(first)).twoFactorStage).toBe("code");

    const second = await anotherSession(email);
    expect(dataOf(await start(second)).twoFactorStage).toBe("code");
    const sms = smsLines().length;
    expectNotStarted(await door.action(first, { intent: "resend-2fa-code" }), "resend");
    expectNotStarted(
      await door.action(first, { intent: "activate-2fa", code: "123456" }),
      "activate",
    );
    expect(smsLines()).toHaveLength(sms);

    expect(dataOf(await start(first)).twoFactorStage).toBe("code");
    const activated = await door.action(first, { intent: "activate-2fa", code: lastSmsCode() });
    expect(dataOf(activated).activated).toBe(true);
    expect(headersOf(activated).getSetCookie().length).toBeGreaterThan(0);
  });
});

describe("/api/settings-security: a start by another session, without the password, or with no password", () => {
  const door = runner(settingsRoute as RouteModule, "/api/settings-security");
  const start = (cookie: string, password: string | null = PASSWORD) =>
    door.action(cookie, { intent: "start-2fa", ...(password === null ? {} : { password }) });

  it("another session of the same person passed the start: this session's three steps are still refused", async () => {
    const { cookie: idle, email, personId } = await candidate();
    const started = await anotherSession(email);
    expect(dataOf(await start(started)).twoFactorStage).toBe("input");

    expectNotStarted(await door.action(idle, PHONE), "number");
    expect(dataOf(await door.action(started, PHONE)).twoFactorStage).toBe("code");
    const code = lastSmsCode();
    const sms = smsLines().length;
    expectNotStarted(await door.action(idle, { intent: "resend-2fa-code" }), "resend");
    expectNotStarted(await door.action(idle, { intent: "activate-2fa", code }), "activate");
    expect(smsLines()).toHaveLength(sms);
    expect(await twoFactorEnabled(personId)).toBe(false);
    expect((await door.loader(idle)).result).toMatchObject({ sms: { enrollment: null } });

    // The session that started goes on with the same code.
    const activated = await door.action(started, { intent: "activate-2fa", code });
    expect(dataOf(activated).activated).toBe(true);
    expect(await twoFactorEnabled(personId)).toBe(true);
  });

  it("a start let through by a recent sign-in, without the password, opens the steps", async () => {
    const { cookie, personId } = await candidate();
    expect(dataOf(await start(cookie, null)).twoFactorStage).toBe("input");
    expect(dataOf(await door.action(cookie, PHONE)).twoFactorStage).toBe("code");
    const activated = await door.action(cookie, { intent: "activate-2fa", code: lastSmsCode() });
    expect(dataOf(activated).activated).toBe(true);
    expect(await twoFactorEnabled(personId)).toBe(true);
  });

  it("a candidate with no password starts without one and goes through", async () => {
    const { cookie, personId } = await candidate();
    const [user] = await t.db
      .select({ id: candidateAuthUsers.id })
      .from(candidateAuthUsers)
      .where(eq(candidateAuthUsers.personId, personId));
    await t.db
      .delete(candidateAuthAccounts)
      .where(
        and(
          eq(candidateAuthAccounts.userId, user?.id ?? ""),
          eq(candidateAuthAccounts.providerId, "credential"),
        ),
      );
    expect(dataOf(await start(cookie, null)).twoFactorStage).toBe("input");
    expect(dataOf(await door.action(cookie, PHONE)).twoFactorStage).toBe("code");
    const resent = await door.action(cookie, { intent: "resend-2fa-code" });
    expect(dataOf(resent).twoFactorStage).toBe("code");
    const activated = await door.action(cookie, { intent: "activate-2fa", code: lastSmsCode() });
    expect(dataOf(activated).activated).toBe(true);
    expect(await twoFactorEnabled(personId)).toBe(true);
  });
});

describe("the sign-in challenge: a signed-in session cannot take it to turn its own two-factor on", () => {
  const settings = runner(settingsRoute as RouteModule, "/api/settings-security");
  const signin = runner(signinRoute as RouteModule, "/signin");

  it("a signed-in session carrying another account's pending challenge cookie is refused by resend, code and backup code", async () => {
    // The other account: two-factor on, signed in with the password, so its
    // pending challenge cookie exists.
    const other = await candidate();
    await registerNumber(other.personId);
    await settings.action(other.cookie, { intent: "start-2fa", password: PASSWORD });
    const enrolled = await settings.action(other.cookie, {
      intent: "activate-2fa",
      code: lastSmsCode(),
    });
    expect(dataOf(enrolled).activated).toBe(true);
    await t.db
      .update(candidateAuthUsers)
      .set({ emailVerified: true })
      .where(eq(candidateAuthUsers.email, other.email));
    const pending = await signInCandidate(
      new Request("http://localhost/signin", { headers: jaHeaders() }),
      { email: other.email, password: PASSWORD },
    );
    expect(pending).toMatchObject({ ok: true, twoFactorPending: true });
    if (!pending.ok) throw new Error("unreachable");
    const pendingCookie = cookieOf(pending.headers);

    // The signed-in session never started; a verified number is on file
    // through the account tab, which has no start.
    const { cookie, personId } = await candidate();
    await registerNumber(personId);
    const both = `${cookie}; ${pendingCookie}`;
    const sms = smsLines().length;

    const resent = await signin.action(both, { intent: "resend-otp" });
    expect(statusOf(resent)).toBe(401);
    expect(smsLines()).toHaveLength(sms);
    for (const sent of [cookie, both]) {
      const coded = await signin.action(sent, { intent: "sms-code", code: "123456" });
      expect(statusOf(coded)).toBe(401);
      const backup = await signin.action(sent, { intent: "backup-code", code: "aaaaa-bbbbb" });
      expect(statusOf(backup)).toBe(400);
    }
    expect(await twoFactorEnabled(personId)).toBe(false);

    // The other account's own challenge still goes through without a session.
    const own = await signin.action(pendingCookie, { intent: "resend-otp" });
    expect(dataOf(own)).toMatchObject({ step: "challenge" });
    const completed = await signin.action(pendingCookie, {
      intent: "sms-code",
      code: lastSmsCode(),
    });
    expect(completed.thrown ?? completed.result).toBeInstanceOf(Response);
  });
});

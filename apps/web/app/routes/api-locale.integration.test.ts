import { randomUUID } from "node:crypto";
import { closeDb, createStaffInvitation, getDb, organizations, persons } from "@matchwire/db";
import { createTestDb, first, type TestDb, truncateAll } from "@matchwire/db/testing";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { signUpCandidate } from "../auth/candidate-actions.server";
import { acceptInvitation, signInStaff } from "../auth/staff-actions.server";
import { getCandidateSession } from "../session.server";
import { getStaffSession } from "../staff-session.server";
import { action } from "./api-locale";
import { CANDIDATE_PROFILE_VERSION } from "@matchwire/schema";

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
      .values({ name: "locale organization", requireStaffTwoFactor: false })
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

function cookieOf(headers: Headers): string {
  return headers
    .getSetCookie()
    .map((line) => line.split(";")[0])
    .join("; ");
}

async function candidateCookie(): Promise<string> {
  const result = await signUpCandidate(new Request("http://localhost/signin"), {
    email: `cand-${randomUUID()}@example.com`,
    password: "correct horse battery",
  });
  if (!result.ok) throw new Error("candidate sign-up failed");
  return cookieOf(result.headers);
}

async function staffCookie(acceptHeaders: HeadersInit = {}): Promise<string> {
  const email = `staff-${randomUUID()}@example.com`;
  const password = "staff password 123";
  const invitation = await createStaffInvitation(
    getDb(),
    { organizationId },
    { email, role: "member", invitedByPersonId: inviterId },
  );
  const accepted = await acceptInvitation(
    new Request("http://localhost/org/invite", { headers: acceptHeaders }),
    {
      token: invitation.token,
      name: "Staff",
      password,
    },
  );
  if (!accepted.ok) throw new Error("staff invitation acceptance failed");
  const signedIn = await signInStaff(new Request("http://localhost/org/signin"), {
    email,
    password,
  });
  if (!signedIn.ok) throw new Error("staff sign-in failed");
  return cookieOf(signedIn.headers);
}

function request(locale: string, cookie?: string, realm?: "candidate" | "staff"): Request {
  return new Request("http://localhost/api/locale", {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      ...(cookie === undefined ? {} : { cookie }),
    },
    body: new URLSearchParams({
      locale,
      returnTo: "/",
      ...(realm === undefined ? {} : { realm }),
    }),
  });
}

const callAction = (input: Request) =>
  action({ request: input, params: {}, context: {} } as Parameters<typeof action>[0]);

describe("POST /api/locale recipient persistence", () => {
  it("candidate switch updates its server-resolved person and the cookie", async () => {
    const cookie = await candidateCookie();
    const session = await getCandidateSession(request("en", cookie));
    if (session === null) throw new Error("candidate session missing");
    const response = (await callAction(request("zh-Hant", cookie))) as Response;
    const [person] = await t.db.select().from(persons).where(eq(persons.id, session.personId));
    expect(person?.locale).toBe("zh-Hant");
    expect(response.headers.get("set-cookie")).toContain("mw_locale=zh-Hant");
  });

  it("an anonymous switch is cookie-only and changes no person row", async () => {
    const before = await t.db.select({ id: persons.id, locale: persons.locale }).from(persons);
    const anonymous = (await callAction(request("zh-Hant"))) as Response;
    const after = await t.db.select({ id: persons.id, locale: persons.locale }).from(persons);
    expect(anonymous.status).toBe(302);
    expect(anonymous.headers.get("set-cookie")).toContain("mw_locale=zh-Hant");
    expect(after).toEqual(before);
  });

  it("a staff switch updates its server-resolved person and the cookie", async () => {
    const cookie = await staffCookie();
    const session = await getStaffSession(request("en", cookie));
    if (session === null) throw new Error("staff session missing");
    const staff = (await callAction(request("zh-Hans", cookie))) as Response;
    const [person] = await t.db.select().from(persons).where(eq(persons.id, session.personId));
    // The column notification mail reads at send time is now the staff member's choice.
    expect(person?.locale).toBe("zh-Hans");
    expect(staff.status).toBe(302);
    expect(staff.headers.get("set-cookie")).toContain("mw_locale=zh-Hans");
  });

  it("accepting an invitation seeds the created staff person's locale from the request's mw_locale cookie", async () => {
    const cookie = await staffCookie({ cookie: "mw_locale=ja" });
    const session = await getStaffSession(request("en", cookie));
    if (session === null) throw new Error("staff session missing");
    const [person] = await t.db.select().from(persons).where(eq(persons.id, session.personId));
    expect(person?.locale).toBe("ja");
  });

  // The browser sends both cookies. The form's realm selects which session supplies the
  // person to update. A missing realm defaults to staff.
  async function bothSessions() {
    const candidate = await candidateCookie();
    const staff = await staffCookie();
    const cookie = `${candidate}; ${staff}`;
    const candidateSession = await getCandidateSession(request("en", cookie));
    const staffSession = await getStaffSession(request("en", cookie));
    if (candidateSession === null || staffSession === null) {
      throw new Error("both sessions must resolve from the joined cookie");
    }
    const localeOf = async (personId: string) =>
      first(await t.db.select().from(persons).where(eq(persons.id, personId))).locale;
    return {
      cookie,
      candidateLocale: () => localeOf(candidateSession.personId),
      staffLocale: () => localeOf(staffSession.personId),
    };
  }

  it("with both sessions, a candidate-face switch persists the candidate's person and leaves the staff row alone", async () => {
    const both = await bothSessions();
    const response = (await callAction(request("zh-Hant", both.cookie, "candidate"))) as Response;
    expect(response.status).toBe(302);
    expect(await both.candidateLocale()).toBe("zh-Hant");
    expect(await both.staffLocale()).toBe("en");
    expect(response.headers.get("set-cookie")).toContain("mw_locale=zh-Hant");
  });

  it.each(["staff", undefined] as const)(
    "with both sessions, a switch naming face %s persists the staff person and leaves the candidate row alone",
    async (realm) => {
      const both = await bothSessions();
      const response = (await callAction(request("zh-Hans", both.cookie, realm))) as Response;
      expect(response.status).toBe(302);
      expect(await both.candidateLocale()).toBe("en");
      expect(await both.staffLocale()).toBe("zh-Hans");
      expect(response.headers.get("set-cookie")).toContain("mw_locale=zh-Hans");
    },
  );

  it("a candidate-face switch carrying only a staff session is 401 and changes neither DB nor cookie", async () => {
    const cookie = await staffCookie();
    const before = await t.db.select({ id: persons.id, locale: persons.locale }).from(persons);
    const result = await callAction(request("zh-Hant", cookie, "candidate"));
    const status =
      result instanceof Response
        ? result.status
        : (result as { init?: { status?: number } }).init?.status;
    const after = await t.db.select({ id: persons.id, locale: persons.locale }).from(persons);
    expect(status).toBe(401);
    expect(after).toEqual(before);
    // React Router's `data()` carries its headers on `init`; read whichever shape came back.
    const headers =
      result instanceof Response
        ? result.headers
        : new Headers((result as { init?: { headers?: HeadersInit } }).init?.headers);
    expect(headers.get("set-cookie")).toBeNull();
  });

  it("invalid candidate value changes neither DB nor cookie", async () => {
    const cookie = await candidateCookie();
    const session = await getCandidateSession(request("en", cookie));
    if (session === null) throw new Error("candidate session missing");
    const result = await callAction(request("de", cookie));
    const status =
      result instanceof Response
        ? result.status
        : (result as { init?: { status?: number } }).init?.status;
    const [person] = await t.db.select().from(persons).where(eq(persons.id, session.personId));
    expect(status).toBe(400);
    expect(person?.locale).toBe("en");
    if (result instanceof Response) expect(result.headers.get("set-cookie")).toBeNull();
  });

  it("a candidate submission with an unresolved session changes neither DB nor cookie", async () => {
    const before = await t.db.select({ id: persons.id, locale: persons.locale }).from(persons);
    const result = await callAction(request("zh-Hant", "mw-cand.session_token=stale", "candidate"));
    const status =
      result instanceof Response
        ? result.status
        : (result as { init?: { status?: number } }).init?.status;
    const after = await t.db.select({ id: persons.id, locale: persons.locale }).from(persons);
    expect(status).toBe(401);
    expect(after).toEqual(before);
    if (result instanceof Response) expect(result.headers.get("set-cookie")).toBeNull();
  });
});

import { randomUUID } from "node:crypto";
import {
  closeDb,
  createStaffInvitation,
  getDb,
  organizations,
  persons,
  staffAuthUsers,
} from "@matchwire/db";
import { STRING_SHORT_MAX_LENGTH, CANDIDATE_PROFILE_VERSION } from "@matchwire/schema";
import { createTestDb, first, type TestDb, truncateAll } from "@matchwire/db/testing";
import { eq } from "drizzle-orm";
import { RouterContextProvider } from "react-router";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { signUpCandidate } from "../auth/candidate-actions.server";
import { acceptInvitation, signInStaff } from "../auth/staff-actions.server";
import { i18nextMiddleware } from "../i18n/i18next.server";
import enSettings from "../locales/en/settings.json";
import { action, loader } from "./api-org-settings-account";

let t: TestDb;
let previousDbUrl: string | undefined;
let organizationId: string;
let inviterId: string;

beforeAll(async () => {
  t = await createTestDb();
  previousDbUrl = process.env.DATABASE_URL;
  process.env.DATABASE_URL = t.url;
  await closeDb();
});
afterAll(async () => {
  await closeDb();
  if (previousDbUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = previousDbUrl;
  await t.drop();
});
beforeEach(async () => {
  await truncateAll(t.db);
  organizationId = first(
    await t.db
      .insert(organizations)
      .values({ name: "Hiring Company", requireStaffTwoFactor: false })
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
  vi.stubEnv("S3_BUCKET", "");
  vi.stubEnv("S3_ACCESS_KEY_ID", "");
  vi.stubEnv("S3_SECRET_ACCESS_KEY", "");
});
afterEach(() => {
  vi.unstubAllEnvs();
});

function cookieOf(headers: Headers): string {
  return headers
    .getSetCookie()
    .map((line) => line.split(";")[0])
    .join("; ");
}

/** Invite + accept + sign in one staff member; returns their cookie + identity. */
async function staffSession(): Promise<{ cookie: string; personId: string; email: string }> {
  const email = `staff-${randomUUID()}@example.com`;
  const password = "staff password 123";
  const created = await createStaffInvitation(
    getDb(),
    { organizationId },
    { email, role: "member", invitedByPersonId: inviterId },
  );
  const accepted = await acceptInvitation(new Request("http://localhost/org/invite"), {
    token: created.token,
    name: "Staff Member",
    password,
  });
  if (!accepted.ok) throw new Error("invitation acceptance failed");
  const signedIn = await signInStaff(new Request("http://localhost/org/signin"), {
    email,
    password,
  });
  if (!signedIn.ok) throw new Error("staff sign-in failed");
  const [person] = await t.db
    .select({ id: persons.id })
    .from(persons)
    .where(eq(persons.email, email));
  if (person === undefined) throw new Error("person missing after acceptance");
  return { cookie: cookieOf(signedIn.headers), personId: person.id, email };
}

async function candidateSession(): Promise<{ cookie: string }> {
  const email = `cand-${randomUUID()}@example.com`;
  const result = await signUpCandidate(new Request("http://localhost/signin"), {
    email,
    password: "correct horse battery",
  });
  if (!result.ok) throw new Error("candidate sign-up failed");
  return { cookie: cookieOf(result.headers) };
}

type Middleware = Parameters<typeof loader>[0];

async function runLoader(cookie?: string): Promise<{ result?: unknown; thrown?: Response }> {
  const request = new Request("http://localhost/api/org-settings-account", {
    headers: cookie === undefined ? {} : { cookie },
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

/** Run the account action on a prebuilt form (multipart-capable) as the router would. */
async function runForm(cookie: string, form: FormData): Promise<unknown> {
  const request = new Request("http://localhost/api/org-settings-account", {
    method: "POST",
    body: form,
    headers: { cookie },
  });
  const context = new RouterContextProvider();
  let result: unknown;
  await i18nextMiddleware({ request, context, params: {} } as never, async () => {
    result = await action({ request, context, params: {} } as unknown as Middleware);
    return new Response(null);
  });
  return result;
}

async function runIntent(cookie: string, fields: Record<string, string>): Promise<unknown> {
  const form = new FormData();
  for (const [key, value] of Object.entries(fields)) form.set(key, value);
  return await runForm(cookie, form);
}

const statusOf = (result: unknown): number | undefined =>
  (result as { init?: { status?: number } }).init?.status;

/** A minimal real PNG header the server-side sniffer accepts. */
function pngBytes(): Uint8Array {
  const bytes = new Uint8Array(33);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  bytes.set([0, 0, 0, 13], 8);
  bytes.set([0x49, 0x48, 0x44, 0x52], 12);
  bytes.set([0, 0, 2, 0], 16); // width 512
  bytes.set([0, 0, 2, 0], 20); // height 512
  return bytes;
}

async function avatarRefOf(personId: string): Promise<string | null> {
  const [row] = await t.db
    .select({ avatarRef: persons.avatarRef })
    .from(persons)
    .where(eq(persons.id, personId));
  return row?.avatarRef ?? null;
}

describe("/api/org-settings-account loader", () => {
  it("redirects anonymous and candidate sessions to /org/signin", async () => {
    const anonymous = await runLoader();
    expect(anonymous.thrown).toBeInstanceOf(Response);
    expect(anonymous.thrown?.status).toBe(302);
    expect(anonymous.thrown?.headers.get("location")).toContain("/org/signin");
    const candidate = await candidateSession();
    const crossRealm = await runLoader(candidate.cookie);
    expect(crossRealm.thrown?.status).toBe(302);
    expect(crossRealm.thrown?.headers.get("location")).toContain("/org/signin");
  });

  it("returns one display name alongside email, storage fallback and saved time zone", async () => {
    const { cookie, email } = await staffSession();
    const { result } = await runLoader(cookie);
    expect(result).toEqual({
      email,
      avatarStorageConfigured: false,
      timeZone: null,
      name: "Staff Member",
    });
  });
});

describe("/api/org-settings-account save-name (ADR-0188)", () => {
  async function nameRowOf(personId: string) {
    const [row] = await t.db
      .select({
        name: persons.name,
        resume: persons.resume,
      })
      .from(persons)
      .where(eq(persons.id, personId));
    return row;
  }

  it("trims and synchronizes the display name across person, resume and staff records and reloads it", async () => {
    const { cookie, personId, email } = await staffSession();
    expect(await runIntent(cookie, { _action: "save-name", name: " Hana Smith " })).toEqual({
      ok: true,
    });
    const row = await nameRowOf(personId);
    expect(row).toMatchObject({ name: "Hana Smith" });
    expect((row!.resume as { basics: { name?: string } }).basics.name).toBe("Hana Smith");
    const [authUser] = await t.db
      .select({ name: staffAuthUsers.name })
      .from(staffAuthUsers)
      .where(eq(staffAuthUsers.email, email));
    expect(authUser?.name).toBe("Hana Smith");
    expect((await runLoader(cookie)).result).toMatchObject({ name: "Hana Smith" });
  });

  it("rejects blank, over-256 and missing names with 400 without writing", async () => {
    const { cookie, personId } = await staffSession();
    const empty = await runIntent(cookie, { _action: "save-name", name: " \t " });
    expect(statusOf(empty)).toBe(400);
    expect((empty as { data: { error: string } }).data.error).toBe(enSettings.account.nameRequired);
    const over = await runIntent(cookie, {
      _action: "save-name",
      name: "a".repeat(STRING_SHORT_MAX_LENGTH + 1),
    });
    expect(statusOf(over)).toBe(400);
    const missing = await runIntent(cookie, {
      _action: "save-name",
    });
    expect(statusOf(missing)).toBe(400);
    expect(await nameRowOf(personId)).toMatchObject({
      name: "Staff Member",
    });
  });
});

describe("/api/org-settings-account action (storage pinned OFF — the e2e/VRT degrade posture)", () => {
  it("saves persons.time_zone and restores device detection on empty input", async () => {
    const { cookie, personId } = await staffSession();
    expect(await runIntent(cookie, { _action: "save-time-zone", timeZone: "Asia/Tokyo" })).toEqual({
      ok: true,
    });
    const [row] = await t.db
      .select({ timeZone: persons.timeZone })
      .from(persons)
      .where(eq(persons.id, personId));
    expect(row?.timeZone).toBe("Asia/Tokyo");
    expect((await runLoader(cookie)).result).toMatchObject({ timeZone: "Asia/Tokyo" });
    expect(await runIntent(cookie, { _action: "save-time-zone", timeZone: "" })).toEqual({
      ok: true,
    });
    expect((await runLoader(cookie)).result).toMatchObject({ timeZone: null });
  });

  it("returns a typed 400 for invalid time zones", async () => {
    const { cookie } = await staffSession();
    const result = await runIntent(cookie, {
      _action: "save-time-zone",
      timeZone: "Not/A_Real_Zone",
    });
    expect(statusOf(result)).toBe(400);
  });

  it("upload-avatar without storage answers the typed degrade with zero writes", async () => {
    const { cookie, personId } = await staffSession();
    const form = new FormData();
    form.set("_action", "upload-avatar");
    form.append(
      "avatar",
      new File([pngBytes().buffer as ArrayBuffer], "avatar.jpg", { type: "image/jpeg" }),
    );
    const result = await runForm(cookie, form);
    expect(statusOf(result)).toBe(400);
    expect((result as { data: unknown }).data).toEqual({
      error: enSettings.avatar.error.storage_unconfigured,
    });
    expect(await avatarRefOf(personId)).toBeNull();
  });

  it("upload-avatar without a file is one invalid submission", async () => {
    const { cookie } = await staffSession();
    const result = await runIntent(cookie, { _action: "upload-avatar" });
    expect(statusOf(result)).toBe(400);
  });

  it("delete-avatar with no avatar is idempotent ok", async () => {
    const { cookie, personId } = await staffSession();
    const result = await runIntent(cookie, { _action: "delete-avatar" });
    expect(result).toEqual({ ok: true });
    expect(await avatarRefOf(personId)).toBeNull();
  });

  it("rejects unknown actions with 400 and redirects anonymous posts to /org/signin", async () => {
    const { cookie } = await staffSession();
    const bad = await runIntent(cookie, { _action: "erase" });
    expect(statusOf(bad)).toBe(400);
    expect(typeof ((bad as { data?: { error?: unknown } }).data?.error ?? null)).toBe("string");
    const form = new FormData();
    form.set("_action", "save-time-zone");
    form.set("timeZone", "Asia/Tokyo");
    const request = new Request("http://localhost/api/org-settings-account", {
      method: "POST",
      body: form,
    });
    const context = new RouterContextProvider();
    let thrown: Response | undefined;
    await i18nextMiddleware({ request, context, params: {} } as never, async () => {
      try {
        await action({ request, context, params: {} } as unknown as Middleware);
      } catch (error) {
        if (error instanceof Response) thrown = error;
        else throw error;
      }
      return new Response(null);
    });
    expect(thrown?.status).toBe(302);
    expect(thrown?.headers.get("location")).toContain("/org/signin");
  });
});

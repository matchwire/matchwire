import { randomUUID } from "node:crypto";
import {
  addToWatchlist,
  closeDb,
  createStaffInvitation,
  getDb,
  organizations,
  persons,
  talentPools,
} from "@matchwire/db";
import {
  createTestDb,
  first,
  surfaceForTest,
  type TestDb,
  truncateAll,
} from "@matchwire/db/testing";
import { eq } from "drizzle-orm";
import { RouterContextProvider } from "react-router";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { acceptInvitation, signInStaff } from "../auth/staff-actions.server";
import { i18nextMiddleware } from "../i18n/i18next.server";
import { action } from "./pools";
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
});

function cookieOf(headers: Headers): string {
  return headers
    .getSetCookie()
    .map((line) => line.split(";")[0])
    .join("; ");
}

/** Invite + accept + sign in one full staff member; returns their cookie. */
async function staffSession(): Promise<{ cookie: string }> {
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
  return { cookie: cookieOf(signedIn.headers) };
}

async function runAction(cookie: string, fields: Record<string, string>): Promise<unknown> {
  const form = new FormData();
  for (const [key, value] of Object.entries(fields)) form.set(key, value);
  const request = new Request("http://localhost/pools", {
    method: "POST",
    body: form,
    headers: { cookie, "accept-language": "en" },
  });
  const context = new RouterContextProvider();
  let result: unknown;
  await i18nextMiddleware({ request, context, params: {} } as never, async () => {
    result = await action({
      request,
      context,
      params: {},
    } as unknown as Parameters<typeof action>[0]);
    return new Response(null);
  });
  return result;
}

const statusOf = (result: unknown): number | undefined =>
  (result as { init?: { status?: number } }).init?.status;
const dataOf = (result: unknown): unknown => (result as { data?: unknown }).data;
const thrownBy = async (run: () => Promise<unknown>): Promise<unknown> =>
  run().then(
    () => undefined,
    (e: unknown) => e,
  );

const poolRows = async () => await t.db.select().from(talentPools);

describe("pools list hands under the fetcher-post marker", () => {
  it("creates a pool and returns {ok:true} for _panel=1 or redirects to /pools with 302 (AC1)", async () => {
    const { cookie } = await staffSession();
    const result = await runAction(cookie, {
      _action: "create-pool",
      name: "Design prospects",
      _panel: "1",
    });
    expect(result).toEqual({ ok: true });
    const created = (await poolRows()).find((row) => row.name === "Design prospects");
    expect(created).not.toBeUndefined();

    // The marker-less leg keeps the byte-identical self-redirect.
    const thrown = await thrownBy(() =>
      runAction(cookie, { _action: "create-pool", name: "Next quarter" }),
    );
    expect(thrown).toBeInstanceOf(Response);
    expect((thrown as Response).status).toBe(302);
    expect((thrown as Response).headers.get("location")).toBe("/pools");
    expect((await poolRows()).some((row) => row.name === "Next quarter")).toBe(true);
  });

  it("deletes the pool and returns {ok:true} for _panel=1 or redirects to /pools with 302 (AC1)", async () => {
    const { cookie } = await staffSession();
    await runAction(cookie, { _action: "create-pool", name: "Pool to delete", _panel: "1" });
    await runAction(cookie, { _action: "create-pool", name: "Pool to keep", _panel: "1" });
    const doomed = first((await poolRows()).filter((row) => row.name === "Pool to delete"));

    const result = await runAction(cookie, {
      _action: "delete-pool",
      poolId: doomed.id,
      _panel: "1",
    });
    expect(result).toEqual({ ok: true });
    expect(await t.db.select().from(talentPools).where(eq(talentPools.id, doomed.id))).toHaveLength(
      0,
    );

    const survivor = first((await poolRows()).filter((row) => row.name === "Pool to keep"));
    const thrown = await thrownBy(() =>
      runAction(cookie, { _action: "delete-pool", poolId: survivor.id }),
    );
    expect(thrown).toBeInstanceOf(Response);
    expect((thrown as Response).status).toBe(302);
    expect((thrown as Response).headers.get("location")).toBe("/pools");
    expect(await poolRows()).toHaveLength(0);
  });

  it("returns identical typed 400 bodies without writes for blank names and watchlist deletion in both modes (AC1)", async () => {
    const { cookie } = await staffSession();
    // Empty (whitespace) name: the same 400 body with and without the marker.
    const bare = await runAction(cookie, { _action: "create-pool", name: "  " });
    const marked = await runAction(cookie, { _action: "create-pool", name: "  ", _panel: "1" });
    expect(statusOf(bare)).toBe(400);
    expect(statusOf(marked)).toBe(400);
    expect(dataOf(marked)).toEqual(dataOf(bare));
    expect(dataOf(bare)).toEqual({ error: "Enter a pool name.", field: "name" });
    expect(await poolRows()).toHaveLength(0);

    // The watchlist refuses deletion identically on both legs.
    const person = first(
      await t.db
        .insert(persons)
        .values({
          name: "Candidate",
          resume: { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name: "Candidate" } },
        })
        .returning(),
    );
    await surfaceForTest(t.db, { organizationId, personId: person.id });
    await addToWatchlist(getDb(), { organizationId }, person.id);
    const watchlist = first((await poolRows()).filter((row) => row.kind === "watchlist"));
    const bareDelete = await runAction(cookie, { _action: "delete-pool", poolId: watchlist.id });
    const markedDelete = await runAction(cookie, {
      _action: "delete-pool",
      poolId: watchlist.id,
      _panel: "1",
    });
    expect(statusOf(bareDelete)).toBe(400);
    expect(statusOf(markedDelete)).toBe(400);
    expect(dataOf(markedDelete)).toEqual(dataOf(bareDelete));
    expect(
      await t.db.select().from(talentPools).where(eq(talentPools.id, watchlist.id)),
    ).toHaveLength(1);
  });
});

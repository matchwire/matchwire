import { randomUUID } from "node:crypto";
import {
  closeDb,
  createStaffInvitation,
  getDb,
  organizations,
  persons,
  threads,
  threadWorkstates,
} from "@matchwire/db";
import { createTestDb, first, type TestDb, truncateAll } from "@matchwire/db/testing";
import { CANDIDATE_PROFILE_VERSION } from "@matchwire/schema";
import { eq } from "drizzle-orm";
import { RouterContextProvider } from "react-router";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { acceptInvitation, signInStaff } from "../auth/staff-actions.server";
import { i18nextMiddleware } from "../i18n/i18next.server";
import { loader } from "./messages";

/**
 * The `/messages` loader's numbered pager against a real database: `?page=N`
 * is clamped into the selected tab's page count, the total is the tab's own
 * count, and an old `?cursor=` is not read.
 */

const PAGE_SIZE = 50;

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

/** Invite + accept + sign in one full staff member; returns cookie + personId. */
async function staffSession(): Promise<{ cookie: string; personId: string }> {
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
  const [person] = await t.db.select().from(persons).where(eq(persons.email, email));
  if (person === undefined) throw new Error("staff person missing");
  return { cookie: cookieOf(signedIn.headers), personId: person.id };
}

/**
 * `count` subject-less threads, one minute apart, newest first in the
 * returned ids — the inbox's own order. `closed` of them (the oldest) carry
 * a closed workstate; `assignee` assigns every one of them.
 */
async function seedThreads(
  count: number,
  options: { closed?: number; assignee?: string } = {},
): Promise<string[]> {
  const base = Date.now() - 86_400_000;
  const rows = await t.db
    .insert(threads)
    .values(
      Array.from({ length: count }, (_, index) => ({
        organizationId,
        createdAt: new Date(base - index * 60_000),
      })),
    )
    .returning();
  const ids = [...rows]
    .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
    .map((row) => row.id);
  const closed = new Set(ids.slice(ids.length - (options.closed ?? 0)));
  const workstates = ids.flatMap((threadId) =>
    closed.has(threadId) || options.assignee !== undefined
      ? [
          {
            organizationId,
            threadId,
            status: closed.has(threadId) ? ("closed" as const) : ("open" as const),
            assigneePersonId: options.assignee ?? null,
          },
        ]
      : [],
  );
  if (workstates.length > 0) await t.db.insert(threadWorkstates).values(workstates);
  return ids;
}

async function runLoader(cookie: string, search: string, threadId?: string) {
  const path = threadId === undefined ? "/messages" : `/messages/${threadId}`;
  const request = new Request(`http://localhost${path}${search}`, {
    headers: { cookie, "accept-language": "en" },
  });
  const context = new RouterContextProvider();
  const params = threadId === undefined ? {} : { threadId };
  let result: Awaited<ReturnType<typeof loader>> | undefined;
  await i18nextMiddleware({ request, context, params } as never, async () => {
    result = await loader({ request, context, params } as unknown as Parameters<typeof loader>[0]);
    return new Response(null);
  });
  if (result === undefined) throw new Error("loader did not run");
  return result;
}

const idsOf = (result: { entries: { threadId: string }[] }): string[] =>
  result.entries.map((entry) => entry.threadId);

describe("/messages loader — the numbered pager", () => {
  it("?page=2 reads from the 51st row and returns page, total and pageSize", async () => {
    const { cookie } = await staffSession();
    const ids = await seedThreads(53);
    const second = await runLoader(cookie, "?tab=all&page=2");
    expect(idsOf(second)).toEqual(ids.slice(PAGE_SIZE));
    expect(second).toMatchObject({ page: 2, total: 53, pageSize: PAGE_SIZE, tab: "all" });
    expect(second).not.toHaveProperty("nextCursor");

    const firstPage = await runLoader(cookie, "?tab=all");
    expect(idsOf(firstPage)).toEqual(ids.slice(0, PAGE_SIZE));
    expect(firstPage).toMatchObject({ page: 1, total: 53 });
  });

  it("an old ?cursor= is not read: no 400, the first page", async () => {
    const { cookie } = await staffSession();
    const ids = await seedThreads(53);
    for (const search of ["?tab=all&cursor=bogus", "?tab=all&cursor=bogus&page=2"]) {
      const result = await runLoader(cookie, search);
      expect(result.total).toBe(53);
      expect(idsOf(result)).toEqual(
        search.includes("page=2") ? ids.slice(PAGE_SIZE) : ids.slice(0, PAGE_SIZE),
      );
    }
  });

  it("uses the selected status or default personal tab count as total", async () => {
    const { cookie, personId } = await staffSession();
    const ids = await seedThreads(55, { closed: 3 });
    const open = await runLoader(cookie, "?tab=open&page=2");
    expect(open).toMatchObject({ page: 2, total: 52, tab: "open" });
    expect(open.total).toBe(open.counts.open);
    expect(idsOf(open)).toEqual(ids.slice(PAGE_SIZE, 52));

    const closed = await runLoader(cookie, "?tab=closed&page=2");
    expect(closed).toMatchObject({ page: 1, total: 3 });
    expect(idsOf(closed)).toEqual(ids.slice(52));

    await t.db.delete(threads).where(eq(threads.organizationId, organizationId));
    const mineIds = await seedThreads(51, { assignee: personId });
    await seedThreads(2);
    const mine = await runLoader(cookie, "?page=2");
    expect(mine).toMatchObject({ page: 2, total: 51, tab: "mine" });
    expect(mine.total).toBe(mine.counts.mine);
    expect(mine.counts.total).toBe(53);
    expect(idsOf(mine)).toEqual(mineIds.slice(PAGE_SIZE));
  });

  it("a selected thread keeps the page: /messages/:threadId?tab=all&page=2", async () => {
    const { cookie } = await staffSession();
    const ids = await seedThreads(53);
    const result = await runLoader(cookie, "?tab=all&page=2", ids[0]);
    expect(result).toMatchObject({ page: 2, total: 53, tab: "all" });
    expect(idsOf(result)).toEqual(ids.slice(PAGE_SIZE));
  });

  it("no thread at all is page 1 of an empty list", async () => {
    const { cookie } = await staffSession();
    const result = await runLoader(cookie, "?tab=all&page=4");
    expect(result).toMatchObject({ entries: [], page: 1, total: 0 });
  });
});

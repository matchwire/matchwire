import { randomUUID } from "node:crypto";
import { closeDb, organizations } from "@matchwire/db";
import { createTestDb, type TestDb, truncateAll } from "@matchwire/db/testing";
import { RouterContextProvider } from "react-router";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { signUpCandidate } from "../auth/candidate-actions.server";
import { i18nextMiddleware } from "../i18n/i18next.server";
import { action, loader } from "./api-settings-connections";

let t: TestDb;
let previousDbUrl: string | undefined;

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
  // Candidate sign-up requires a seeded organization.
  await t.db.insert(organizations).values({ name: "organization A" });
});

function cookieOf(headers: Headers): string {
  return headers
    .getSetCookie()
    .map((line) => line.split(";")[0])
    .join("; ");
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

type LoaderData = Awaited<ReturnType<typeof loader>>;

async function runLoader(cookie?: string): Promise<LoaderData> {
  const request = new Request("http://localhost/api/settings-connections", {
    headers: cookie === undefined ? {} : { cookie },
  });
  const context = new RouterContextProvider();
  let result: LoaderData | undefined;
  await i18nextMiddleware({ request, context, params: {} } as never, async () => {
    result = await loader({ request, context, params: {} } as unknown as Parameters<
      typeof loader
    >[0]);
    return new Response(null);
  });
  if (result === undefined) throw new Error("loader returned nothing");
  return result;
}

async function runAction(cookie: string, fields: Record<string, string>): Promise<unknown> {
  const form = new FormData();
  for (const [key, value] of Object.entries(fields)) form.set(key, value);
  const request = new Request("http://localhost/api/settings-connections", {
    method: "POST",
    body: form,
    headers: { cookie },
  });
  const context = new RouterContextProvider();
  let result: unknown;
  await i18nextMiddleware({ request, context, params: {} } as never, async () => {
    result = await action({ request, context, params: {} } as unknown as Parameters<
      typeof action
    >[0]);
    return new Response(null);
  });
  return result;
}

const statusOf = (result: unknown): number | undefined =>
  (result as { init?: { status?: number } }).init?.status;

describe("/api/settings-connections (calendar-only)", () => {
  it("redirects an unauthenticated visitor to /signin", async () => {
    const thrown = await runLoader().then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(thrown).toBeInstanceOf(Response);
    expect((thrown as Response).status).toBe(302);
    // The resource wire is not a restorable document destination, so the
    // gate keeps the plain entrance (no returnTo).
    expect((thrown as Response).headers.get("location")).toBe("/signin");
  });

  it("the loader ships the calendar slice and nothing else — no credential keys survive here", async () => {
    const { cookie } = await candidateSession();
    const data = await runLoader(cookie);
    expect(Object.keys(data)).toEqual(["calendar"]);
    expect(data.calendar.configured).toBe(false);
    expect(data.calendar.connections).toEqual([]);
  });

  it("an unknown intent answers 400", async () => {
    const { cookie } = await candidateSession();
    expect(statusOf(await runAction(cookie, { _action: "nope" }))).toBe(400);
  });

  it("calendar-disconnect validates its id before any write", async () => {
    const { cookie } = await candidateSession();
    expect(
      statusOf(await runAction(cookie, { _action: "calendar-disconnect", id: "not-a-uuid" })),
    ).toBe(400);
    // A well-formed unknown id is a silent no-op, never a 500.
    expect(await runAction(cookie, { _action: "calendar-disconnect", id: randomUUID() })).toEqual({
      ok: true,
    });
  });
});

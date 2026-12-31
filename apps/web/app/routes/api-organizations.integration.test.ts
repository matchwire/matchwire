import { randomUUID } from "node:crypto";
import { closeDb, organizationKnownNames, organizations } from "@matchwire/db";
import { createTestDb, type TestDb, truncateAll } from "@matchwire/db/testing";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { signUpCandidate } from "../auth/candidate-actions.server";
import { action, loader } from "./api-organizations";

/**
 * With a real database (ADR-0056), the registered-organization name search
 * reads the bounded `searchOrganizations` choke through the same route shape
 * as `/api/companies` (that suite owns the staff-realm coverage of the shared
 * session machinery; the limit clamp is pinned at the choke's own
 * integration tests). Here: the anonymous refusal, the id-carrying hit shape
 * with the flat substring reaching through a legal-form prefix, the ADR-0153
 * query ceiling, and the method refusal.
 */

let t: TestDb;
let previousUrl: string | undefined;
let hogeId: string;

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
  // Candidate sign-up gates on initial setup: at least one organization.
  const [hoge] = await t.db
    .insert(organizations)
    .values({ name: "株式会社Hoge", requireStaffTwoFactor: false })
    .returning();
  if (hoge === undefined) throw new Error("organization seed failed");
  hogeId = hoge.id;
  await t.db.insert(organizations).values({ name: "Unrelated Trading" });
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

function argsFor(url: string, cookie?: string) {
  return {
    request: new Request(url, cookie === undefined ? undefined : { headers: { cookie } }),
    params: {},
    context: {},
  } as Parameters<typeof loader>[0];
}

async function thrownBy(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (thrown) {
    return thrown;
  }
  throw new Error("expected the loader to throw");
}

type LoaderData = { hits: Array<{ id: string; name: string; matchedName?: string }> };

describe("/api/organizations", () => {
  it("unauthenticated → 401 (no directory for the anonymous)", async () => {
    const thrown = await thrownBy(loader(argsFor("http://localhost/api/organizations?q=hoge")));
    expect((thrown as { init?: { status?: number } }).init?.status).toBe(401);
  });

  it("hits carry pickable ids; the substring reaches through the legal-form prefix", async () => {
    const cookie = await candidateCookie();
    const result = (await loader(
      argsFor("http://localhost/api/organizations?q=hoge", cookie),
    )) as LoaderData;
    // “hoge” matches the prefixed name without any legal-form stripping, and the
    // hit is `{ id, name }` — identity to pick, not harvested text.
    expect(result.hits).toEqual([{ id: hogeId, name: "株式会社Hoge" }]);
  });

  it("a declared known name surfaces its org with matchedName passed through as-is", async () => {
    await t.db
      .insert(organizationKnownNames)
      .values({ organizationId: hogeId, name: "Former Hoge name" });
    const cookie = await candidateCookie();
    const result = (await loader(
      argsFor("http://localhost/api/organizations?q=Former", cookie),
    )) as LoaderData;
    expect(result.hits).toEqual([
      { id: hogeId, name: "株式会社Hoge", matchedName: "Former Hoge name" },
    ]);
  });

  it("empty / whitespace-only q → { hits: [] } (choke-point short-circuit)", async () => {
    const cookie = await candidateCookie();
    expect(await loader(argsFor("http://localhost/api/organizations", cookie))).toEqual({
      hits: [],
    });
  });

  it("q over the SHORT ceiling (256) → machine-readable 400", async () => {
    const cookie = await candidateCookie();
    const q = "a".repeat(257);
    const thrown = await thrownBy(
      loader(argsFor(`http://localhost/api/organizations?q=${q}`, cookie)),
    );
    expect((thrown as { init?: { status?: number } }).init?.status).toBe(400);
  });

  it("POST → machine-readable 405 with Allow: GET", async () => {
    const response = await action();
    expect(response.status).toBe(405);
    expect(response.headers.get("Allow")).toBe("GET");
  });
});

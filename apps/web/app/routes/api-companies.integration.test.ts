import { randomUUID } from "node:crypto";
import { closeDb, organizations } from "@matchwire/db";
import { createTestDb, type TestDb, truncateAll } from "@matchwire/db/testing";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { signUpCandidate } from "../auth/candidate-actions.server";
import { action, loader } from "./api-companies";

/**
 * With a real database (ADR-0056), the company-name typeahead reads the
 * harvested aggregate through the same choke shape as `/api/skills` (that
 * suite owns the staff-realm and limit-clamp coverage of the shared
 * machinery). Here: the anonymous refusal, the k-threshold with the flat
 * substring reaching through a legal-form prefix, the ADR-0153 query
 * ceiling, and the method refusal.
 */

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
  // Candidate sign-up gates on initial setup: at least one organization.
  await t.db.insert(organizations).values({ name: "Hiring Company", requireStaffTwoFactor: false });
  await t.db.execute(sql`
    INSERT INTO company_terms (normalized, display, person_count) VALUES
      (mw_normalize_skill_term('株式会社Hoge'), '株式会社Hoge', 3),
      (mw_normalize_skill_term('Hoge Labs'), 'Hoge Labs', 2)
  `);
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

type LoaderData = { hits: Array<{ display: string }> };

describe("/api/companies", () => {
  it("unauthenticated → 401 (no aggregate for the anonymous)", async () => {
    const thrown = await thrownBy(loader(argsFor("http://localhost/api/companies?q=hoge")));
    expect((thrown as { init?: { status?: number } }).init?.status).toBe(401);
  });

  it("the substring reaches through the legal-form prefix; sub-threshold terms stay invisible", async () => {
    const cookie = await candidateCookie();
    const result = (await loader(
      argsFor("http://localhost/api/companies?q=hoge", cookie),
    )) as LoaderData;
    // “Hoge” matches the prefixed name without any legal-form stripping; the
    // 2-person "Hoge Labs" stays below the k-threshold. Counts never return.
    expect(result.hits).toEqual([{ display: "株式会社Hoge" }]);
  });

  it("empty / whitespace-only q → { hits: [] } (choke-point short-circuit)", async () => {
    const cookie = await candidateCookie();
    expect(await loader(argsFor("http://localhost/api/companies", cookie))).toEqual({ hits: [] });
  });

  it("q over the SHORT ceiling (256) → machine-readable 400", async () => {
    const cookie = await candidateCookie();
    const q = "a".repeat(257);
    const thrown = await thrownBy(loader(argsFor(`http://localhost/api/companies?q=${q}`, cookie)));
    expect((thrown as { init?: { status?: number } }).init?.status).toBe(400);
  });

  it("POST → machine-readable 405 with Allow: GET", async () => {
    const response = await action();
    expect(response.status).toBe(405);
    expect(response.headers.get("Allow")).toBe("GET");
  });
});

import { randomUUID } from "node:crypto";
import {
  closeDb,
  createStaffInvitation,
  EMBEDDING_DIMENSIONS,
  getDb,
  occupations,
  organizations,
  persons,
  upsertOccupationVocabulary,
} from "@matchwire/db";
import { createTestDb, first, type TestDb, truncateAll } from "@matchwire/db/testing";
import { EMBEDDING_MODEL } from "@matchwire/rag";
import { eq, sql } from "drizzle-orm";
import { RouterContextProvider } from "react-router";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { signUpCandidate } from "../auth/candidate-actions.server";
import { acceptInvitation, signInStaff } from "../auth/staff-actions.server";
import { i18nextMiddleware } from "../i18n/i18next.server";
import { action, loader } from "./api-occupation-suggestions";
import { CANDIDATE_PROFILE_VERSION, type OrgMemberRole } from "@matchwire/schema";

const embedCalls: string[][] = [];
let embedThrows = false;
vi.mock("@matchwire/rag", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@matchwire/rag")>();
  return {
    ...actual,
    embedTexts: vi.fn(async (texts: string[]): Promise<number[][]> => {
      embedCalls.push(texts);
      if (embedThrows) throw new Error("embedder down");
      return texts.map(() => angleEmbedding(0));
    }),
  };
});

/** A unit vector at `radians` from the query vector: cos/sin in the first two axes. */
function angleEmbedding(radians: number): number[] {
  const v = new Array<number>(EMBEDDING_DIMENSIONS).fill(0);
  v[0] = Math.cos(radians);
  v[1] = Math.sin(radians);
  return v;
}
/** The angle whose cosine distance to the query is `distance`. */
const atDistance = (distance: number): number[] => angleEmbedding(Math.acos(1 - distance));
/** One row embedded by the running embedder at `distance` from the query. */
const embeddedAt = (distance: number) => ({
  embedding: atDistance(distance),
  embeddingModel: EMBEDDING_MODEL,
  embeddingDims: EMBEDDING_DIMENSIONS,
});

let t: TestDb;
let previousUrl: string | undefined;
let organizationId: string;
let inviterId: string;

const SRE_URI = "http://data.europa.eu/esco/occupation/test-sre";
const SWE_URI = "http://data.europa.eu/esco/occupation/test-swe";
const PM_URI = "http://data.europa.eu/esco/occupation/test-pm";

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
  await upsertOccupationVocabulary(t.db, {
    entries: [
      {
        escoUri: SRE_URI,
        names: {
          en: "site reliability engineer",
          ja: "サイト信頼性エンジニア",
          zhHans: "网站可靠性工程师",
          zhHant: "網站可靠性工程師",
        },
      },
      {
        escoUri: SWE_URI,
        names: {
          en: "software engineer",
          ja: "ソフトウェアエンジニア",
          zhHans: "software engineer",
          zhHant: "software engineer",
        },
      },
      {
        escoUri: PM_URI,
        names: {
          en: "product manager",
          ja: "プロダクトマネージャー",
          zhHans: "product manager",
          zhHant: "product manager",
        },
      },
    ],
  });
  // Every row embedded, all a quarter turn away (distance 1 — in the index,
  // outside the 0.75 threshold); a test places exactly the rows it wants near.
  await t.db.update(occupations).set(embeddedAt(1));
  embedCalls.length = 0;
  embedThrows = false;
});

const idOf = async (escoUri: string): Promise<string> =>
  first(
    await t.db
      .select({ id: occupations.id })
      .from(occupations)
      .where(eq(occupations.escoUri, escoUri)),
  ).id;
const placeAt = async (escoUri: string, distance: number): Promise<void> => {
  await t.db.update(occupations).set(embeddedAt(distance)).where(eq(occupations.escoUri, escoUri));
};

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

/** Invite + accept + sign in one staff member of the given role; returns their cookie. */
async function staffCookie(role: OrgMemberRole = "member"): Promise<string> {
  const email = `staff-${randomUUID()}@example.com`;
  const password = "staff password 123";
  const created = await createStaffInvitation(
    getDb(),
    { organizationId },
    { email, role, invitedByPersonId: inviterId },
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
  return cookieOf(signedIn.headers);
}

type Hit = { id: string; name: string; exact: boolean };
type LoaderData = { title: string; hits: Hit[] };

/** Runs the loader inside the i18n middleware so gate refusals can render their catalog copy. */
async function runLoader(title: string | undefined, cookie?: string): Promise<unknown> {
  const url = new URL("http://localhost/api/occupation-suggestions");
  if (title !== undefined) url.searchParams.set("title", title);
  const request = new Request(url, {
    headers: cookie === undefined ? {} : { cookie },
  });
  const context = new RouterContextProvider();
  let result: unknown;
  await i18nextMiddleware({ request, context, params: {} } as never, async () => {
    result = await loader({ request, params: {}, context } as unknown as Parameters<
      typeof loader
    >[0]);
    return new Response(null);
  });
  return result;
}

async function thrownBy(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (thrown) {
    return thrown;
  }
  throw new Error("expected the loader to throw");
}

/** The staff door's refusal for a caller with no staff session: the sign-in redirect. */
function expectStaffSignInRedirect(thrown: unknown): void {
  expect(thrown).toBeInstanceOf(Response);
  const response = thrown as Response;
  expect(response.status).toBe(302);
  expect(response.headers.get("Location")).toContain("signin");
}

describe("/api/occupation-suggestions", () => {
  it("AC8 — unauthenticated → the staff sign-in redirect (no vocabulary for the anonymous)", async () => {
    expectStaffSignInRedirect(await thrownBy(runLoader("SRE")));
  });

  it("AC8 — candidate session → the staff door refuses too (an employer-only surface)", async () => {
    const cookie = await candidateCookie();
    expectStaffSignInRedirect(await thrownBy(runLoader("SRE", cookie)));
  });

  it("AC8 — evaluator → 403 (the shared full-staff subtraction)", async () => {
    const cookie = await staffCookie("evaluator");
    const thrown = await thrownBy(runLoader("SRE", cookie));
    const status = (thrown as { init?: { status?: number } }).init?.status;
    expect(status).toBe(403);
  });

  it("AC1 — staff session: the en display name as the title answers { title, hits } — that row first as exact (en names by default), each hit exactly { id, name, exact }, no mode, the title embedded ONCE", async () => {
    const cookie = await staffCookie();
    const result = (await runLoader("site reliability engineer", cookie)) as LoaderData;
    expect(result).toEqual({
      title: "site reliability engineer",
      hits: [{ id: await idOf(SRE_URI), name: "site reliability engineer", exact: true }],
    });
    // The key sets by identity: no `mode` beside the title, and no `uri`,
    // `label`, `matchedLabel` or `distance` on a hit.
    expect(Object.keys(result).sort()).toEqual(["hits", "title"]);
    for (const hit of result.hits) expect(Object.keys(hit).sort()).toEqual(["exact", "id", "name"]);
    expect(embedCalls).toEqual([["site reliability engineer"]]);
  });

  it("AC2 — mw_locale=ja / zh-Hant cookies: the SAME title answers the viewer's display name", async () => {
    const cookie = await staffCookie();
    const ja = (await runLoader(
      "site reliability engineer",
      `${cookie}; mw_locale=ja`,
    )) as LoaderData;
    expect(ja.hits).toEqual([
      { id: await idOf(SRE_URI), name: "サイト信頼性エンジニア", exact: true },
    ]);
    const hant = (await runLoader(
      "site reliability engineer",
      `${cookie}; mw_locale=zh-Hant`,
    )) as LoaderData;
    expect(hant.hits).toEqual([{ id: await idOf(SRE_URI), name: "網站可靠性工程師", exact: true }]);
  });

  it("AC3 — a three-word title is ONE query (no fan-out): the whole title embedded once, the rows within 0.75 as neighbours in distance order, the row at 0.9 absent", async () => {
    const cookie = await staffCookie();
    await placeAt(SRE_URI, 0.1);
    await placeAt(SWE_URI, 0.2);
    await placeAt(PM_URI, 0.9);
    const result = (await runLoader(
      "Senior Backend Engineer",
      `${cookie}; mw_locale=ja`,
    )) as LoaderData;
    expect(result.hits).toEqual([
      { id: await idOf(SRE_URI), name: "サイト信頼性エンジニア", exact: false },
      { id: await idOf(SWE_URI), name: "ソフトウェアエンジニア", exact: false },
    ]);
    expect(embedCalls).toEqual([["Senior Backend Engineer"]]);
  });

  it("AC4 — no title / whitespace-only / a lone middle dot → { title, hits: [] } without calling the embedder (the choke's short-circuit)", async () => {
    const cookie = await staffCookie();
    expect(await runLoader(undefined, cookie)).toEqual({ title: "", hits: [] });
    expect(await runLoader("  ", cookie)).toEqual({ title: "  ", hits: [] });
    expect(await runLoader("・", cookie)).toEqual({ title: "・", hits: [] });
    expect(embedCalls).toEqual([]);
  });

  it("AC5 — the embedder throwing never throws here: the exact display-name rows alone answer (exact_only inherited, unsaid)", async () => {
    const cookie = await staffCookie();
    await placeAt(SWE_URI, 0.2); // would show as a neighbour in semantic mode
    embedThrows = true;
    expect(await runLoader("site reliability engineer", `${cookie}; mw_locale=ja`)).toEqual({
      title: "site reliability engineer",
      hits: [{ id: await idOf(SRE_URI), name: "サイト信頼性エンジニア", exact: true }],
    });
    expect(await runLoader("software", cookie)).toEqual({ title: "software", hits: [] });
  });

  it("AC7 — a zero-hit title writes nothing: the row count and a digest of every row are unchanged", async () => {
    const cookie = await staffCookie();
    const census = async () =>
      first(
        await t.db
          .select({
            rows: sql<number>`count(*)::int`,
            digest: sql<
              string | null
            >`md5(string_agg(${occupations}::text, '|' order by ${occupations.id}))`,
          })
          .from(occupations),
      );
    const before = await census();
    expect(await runLoader("Unknown role zzz", cookie)).toEqual({
      title: "Unknown role zzz",
      hits: [],
    });
    expect(await census()).toEqual(before);
    expect(before.rows).toBe(3);
  });

  it("AC8 — POST → machine-readable 405 with Allow: GET", async () => {
    const response = await action();
    expect(response.status).toBe(405);
    expect(response.headers.get("Allow")).toBe("GET");
  });
});

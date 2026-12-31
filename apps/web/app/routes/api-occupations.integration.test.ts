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
import { eq, isNull, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { signUpCandidate } from "../auth/candidate-actions.server";
import { acceptInvitation, signInStaff } from "../auth/staff-actions.server";
import { action, loader } from "./api-occupations";
import { CANDIDATE_PROFILE_VERSION } from "@matchwire/schema";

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
  // Vocabulary seed through the ONE write core (owner-role harness db).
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

async function staffCookie(): Promise<string> {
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
  return cookieOf(signedIn.headers);
}

function argsFor(url: string, cookie?: string, init: RequestInit = {}) {
  return {
    request: new Request(url, {
      ...init,
      headers: { ...(cookie === undefined ? {} : { cookie }), ...(init.headers ?? {}) },
    }),
    params: {},
    context: {},
  } as Parameters<typeof loader>[0];
}

/** A POST to the route's action — a form body, the way the combobox's fetcher sends it (`text=<word>`), or a raw body with its own media type. */
function postArgs(
  body: string | URLSearchParams,
  cookie?: string,
  contentType = "application/x-www-form-urlencoded",
) {
  return argsFor("http://localhost/api/occupations", cookie, {
    method: "POST",
    headers: { "content-type": contentType },
    body,
  }) as unknown as Parameters<typeof action>[0];
}

const textForm = (text: string) => new URLSearchParams({ text });

type CreateResult = { id: string; name: string; created: boolean };
type RefusedResult = { data: { error: string; reason?: string }; init: { status: number } };

const userRows = async () =>
  await getDb()
    .select({ id: occupations.id, nameJa: occupations.nameJa })
    .from(occupations)
    .where(isNull(occupations.escoUri));

async function thrownBy(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (thrown) {
    return thrown;
  }
  throw new Error("expected the loader to throw");
}

type LoaderData = {
  mode: "semantic" | "exact_only";
  hits: Array<{ id: string; name: string; exact: boolean }>;
};

describe("/api/occupations", () => {
  it("unauthenticated → 401 (no vocabulary for the anonymous)", async () => {
    const thrown = await thrownBy(loader(argsFor("http://localhost/api/occupations?q=sre")));
    const status = (thrown as { init?: { status?: number } }).init?.status;
    expect(status).toBe(401);
  });

  it("AC9 — candidate session: the en display name typed answers { mode: semantic, hits } — that row first as exact (en names by default), the neighbour within 0.75 after it, each hit exactly { id, name, exact }", async () => {
    const cookie = await candidateCookie();
    await placeAt(SWE_URI, 0.2);
    const result = (await loader(
      argsFor("http://localhost/api/occupations?q=site%20reliability%20engineer", cookie),
    )) as LoaderData;
    expect(result).toEqual({
      mode: "semantic",
      hits: [
        { id: await idOf(SRE_URI), name: "site reliability engineer", exact: true },
        { id: await idOf(SWE_URI), name: "software engineer", exact: false },
      ],
    });
    for (const hit of result.hits) expect(Object.keys(hit).sort()).toEqual(["exact", "id", "name"]);
    expect(embedCalls).toEqual([["site reliability engineer"]]);
  });

  it("AC9 — mw_locale=ja cookie: the SAME English query answers the ja display name (the typed spelling is not echoed)", async () => {
    const cookie = await candidateCookie();
    const result = (await loader(
      argsFor(
        "http://localhost/api/occupations?q=site%20reliability%20engineer",
        `${cookie}; mw_locale=ja`,
      ),
    )) as LoaderData;
    expect(result.hits).toEqual([
      { id: await idOf(SRE_URI), name: "サイト信頼性エンジニア", exact: true },
    ]);
  });

  it("AC9 — mw_locale=zh-Hans / zh-Hant cookies pass through to the vocabulary locale", async () => {
    const cookie = await candidateCookie();
    const hans = (await loader(
      argsFor(
        "http://localhost/api/occupations?q=site%20reliability%20engineer",
        `${cookie}; mw_locale=zh-Hans`,
      ),
    )) as LoaderData;
    expect(hans.hits[0]).toEqual({
      id: await idOf(SRE_URI),
      name: "网站可靠性工程师",
      exact: true,
    });
    const hant = (await loader(
      argsFor(
        "http://localhost/api/occupations?q=site%20reliability%20engineer",
        `${cookie}; mw_locale=zh-Hant`,
      ),
    )) as LoaderData;
    expect(hant.hits[0]).toEqual({
      id: await idOf(SRE_URI),
      name: "網站可靠性工程師",
      exact: true,
    });
  });

  it("AC9 — staff session: the same endpoint serves the employer realm too", async () => {
    const cookie = await staffCookie();
    await placeAt(SRE_URI, 0.1);
    await placeAt(SWE_URI, 0.2);
    const result = (await loader(
      argsFor("http://localhost/api/occupations?q=engineer", cookie),
    )) as LoaderData;
    expect(result.mode).toBe("semantic");
    expect(result.hits.map((hit) => hit.name)).toEqual([
      "site reliability engineer",
      "software engineer",
    ]);
    expect(result.hits.every((hit) => hit.exact === false)).toBe(true);
  });

  it("AC9 — empty / whitespace-only q → { mode: semantic, hits: [] } without calling the embedder (choke-point short-circuit)", async () => {
    const cookie = await candidateCookie();
    expect(await loader(argsFor("http://localhost/api/occupations", cookie))).toEqual({
      mode: "semantic",
      hits: [],
    });
    expect(await loader(argsFor("http://localhost/api/occupations?q=%20%20", cookie))).toEqual({
      mode: "semantic",
      hits: [],
    });
    expect(embedCalls).toEqual([]);
  });

  it("AC9 — limit clamps to 1..20 and non-numeric falls back to the default", async () => {
    const cookie = await candidateCookie();
    await placeAt(SRE_URI, 0.1);
    await placeAt(SWE_URI, 0.2);
    const one = (await loader(
      argsFor("http://localhost/api/occupations?q=engineer&limit=1", cookie),
    )) as LoaderData;
    expect(one.hits).toHaveLength(1);
    const zero = (await loader(
      argsFor("http://localhost/api/occupations?q=engineer&limit=0", cookie),
    )) as LoaderData;
    expect(zero.hits).toHaveLength(1);
    const invalid = (await loader(
      argsFor("http://localhost/api/occupations?q=engineer&limit=abc", cookie),
    )) as LoaderData;
    expect(invalid.hits).toHaveLength(2);
    const huge = (await loader(
      argsFor("http://localhost/api/occupations?q=engineer&limit=999", cookie),
    )) as LoaderData;
    expect(huge.hits.length).toBeLessThanOrEqual(20);
  });

  it("AC9 — the embedder throwing degrades to mode exact_only with the exact display-name rows alone (no throw, no error)", async () => {
    const cookie = await candidateCookie();
    await placeAt(SWE_URI, 0.2); // would show as a neighbour in semantic mode
    embedThrows = true;
    expect(
      await loader(
        argsFor(
          "http://localhost/api/occupations?q=site%20reliability%20engineer",
          `${cookie}; mw_locale=ja`,
        ),
      ),
    ).toEqual({
      mode: "exact_only",
      hits: [{ id: await idOf(SRE_URI), name: "サイト信頼性エンジニア", exact: true }],
    });
    expect(await loader(argsFor("http://localhost/api/occupations?q=software", cookie))).toEqual({
      mode: "exact_only",
      hits: [],
    });
  });

  it("AC9 — a zero-hit query writes nothing: the row count and a digest of every row are unchanged", async () => {
    const cookie = await candidateCookie();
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
    expect(await loader(argsFor("http://localhost/api/occupations?q=zzz", cookie))).toEqual({
      mode: "semantic",
      hits: [],
    });
    expect(await census()).toEqual(before);
    expect(before.rows).toBe(2);
  });

  it("PUT → machine-readable 405 with Allow: GET, POST", async () => {
    const response = (await action(
      argsFor("http://localhost/api/occupations", undefined, { method: "PUT" }),
    )) as Response;
    expect(response.status).toBe(405);
    expect(response.headers.get("Allow")).toBe("GET, POST");
  });
});

describe("POST /api/occupations — add as typed", () => {
  it("AC11 — anonymous → 401 with no row", async () => {
    const thrown = await thrownBy(action(postArgs(textForm("Events coordinator"))));
    expect((thrown as { init?: { status?: number } }).init?.status).toBe(401);
    expect(await userRows()).toEqual([]);
  });

  it("AC11 — a candidate session creates the row and gets its number; the same word again folds (created: false); a staff session lands the same door", async () => {
    const candidate = await candidateCookie();
    const created = (await action(postArgs(textForm(" Bookkeeper "), candidate))) as CreateResult;
    expect(created).toEqual({ id: expect.any(String), name: "Bookkeeper", created: true });
    expect(await userRows()).toEqual([{ id: created.id, nameJa: "Bookkeeper" }]);

    const again = (await action(postArgs(textForm("Book　keeper"), candidate))) as CreateResult;
    expect(again).toEqual({ id: created.id, name: "Book　keeper", created: false });
    expect(await userRows()).toHaveLength(1);

    const staff = await staffCookie();
    const staffCreated = (await action(postArgs(textForm("IT generalist"), staff))) as CreateResult;
    expect(staffCreated).toEqual({
      id: expect.any(String),
      name: "IT generalist",
      created: true,
    });
    expect(staffCreated.id).not.toBe(created.id);
    expect(await userRows()).toHaveLength(2);
  });

  it("AC12 — an empty word, a body that is not a form or carries no text, a keyless word and a 257-character word are RETURNED as 400 invalid_text with the reason; nothing is written", async () => {
    const cookie = await candidateCookie();
    const cases: Array<[string, Parameters<typeof action>[0], string]> = [
      ["empty", postArgs(textForm(""), cookie), "empty"],
      ["whitespace", postArgs(textForm("   "), cookie), "empty"],
      [
        "no text field",
        postArgs(new URLSearchParams({ word: "Events coordinator" }), cookie),
        "empty",
      ],
      [
        "a JSON body, not a form",
        postArgs(JSON.stringify({ text: "Events coordinator" }), cookie, "application/json"),
        "empty",
      ],
      ["keyless", postArgs(textForm("・"), cookie), "no_key"],
      ["257 characters", postArgs(textForm("a".repeat(257)), cookie), "too_long"],
    ];
    for (const [label, args, reason] of cases) {
      const result = (await action(args)) as RefusedResult;
      expect(result.init.status, label).toBe(400);
      expect(result.data, label).toEqual({ error: "invalid_text", reason });
    }
    expect(await userRows()).toEqual([]);
  });
});
